import { test } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { h, render } from "preact";
import {
  emptyState,
  formatSanitizedDiagnostics,
  normalizeCockpitState,
  normalizeBrain,
  type CockpitAdapter,
  type CockpitNode,
  type CockpitState,
  clampContextThresholds,
  type CockpitUiSettings,
} from "./cockpitContract";
import {
  computeStarMapLayout,
  starLayoutStaysInside,
  starTierFor,
  STAR_ALERT_SIZE,
  STAR_ACTIVE_MIN_HEIGHT,
  STAR_ACTIVE_SIZE,
  STAR_BRAIN_SIZE,
  STAR_SETTLED_STRIP_HEIGHT,
  starDependencyEdges,
  STAR_GEM_SIZE,
  type StarMapLayout,
  starConnectedComponent,
  starSettledGemColumns,
  STAR_MARGIN,
} from "./topoLayout";
import {
  stackedBarGeometry,
  comparisonScaleMax,
  formatCompactTokens,
  formatBrainMeta,
  formatSubagentMeta,
} from "./scorecardMath";
import {
  assignGraphLanes,
  branchOrigin,
  graphRowCenterY,
  laneSegments,
  toggleAccordion,
  type GraphLaneAssignment,
  type GraphRowMetrics,
  GRAPH_TRUNK_FORK_MIN_SPAN,
  rootForkFromY,
  type GraphLaneNode,
  branchColor,
  GRAPH_BRANCH_COLORS,
  GRAPH_INDEPENDENT_LANES,
  graphSvgHeight,
  graphTrackWidth,
} from "./gitGraph";
import {
  SETTINGS_SECTION_KEYS,
  guardSettingsSnapshot,
  SettingsView,
  SETTINGS_OPTIMISTIC_HOLD_MS,
} from "../components/settings/SettingsView";
import {
  buildFileUri,
  isMethodNotFound,
} from "./fileUri";
import { HOVER_INTENT_MS } from "./miniTopo";
import {
  i18n,
  resolveLanguage,
  setLanguage,
  t,
  EN,
  ZH,
  contextBucketLabel,
  getLanguage,
} from "../i18n";
import {
  BRAIN_STATE_PALETTES,
  brainOrbPalette,
  brainOrbState,
} from "../orbFamily";
import { brainGraphStatus, formatNativeLaunchTarget, GitGraphView } from "../components/GitGraphView";
import { CockpitView } from "../components/CockpitView";
import {
  createHappyDom,
  flush,
  installHappyDomGlobals,
  renderScorecardHtml,
  renderSettingsHtml,
} from "../../../tests/helpers/happyDom";
import { createFetchCoordinator } from "./fetchCoordinator";
import {
  failureBannerMarkup,
  failureReasonText,
  resolutionNoteMarkup,
} from "./failureDiagnostics";

(() => {
// Cockpit view contract: dual-bar scorecard, two-tier Star Map, Git Graph
// lanes, floating popover, settings/i18n and native file URIs.
/// <reference lib="dom" />



async function fixtureState(scenario = "complex_swarm") {
  const { createFixtureResponder } = await import(pathToFileURL(path.resolve("ui/dev/fixtures.mjs")).href);
  const respond = createFixtureResponder();
  const response = respond(scenario, "side_panel", "app_job_action", { action: "get_cockpit_state" });
  return normalizeCockpitState(response.structuredContent);
}

/* ------------------------------------------------------------------ *
 * 1. Equal-scale dual bars
 * ------------------------------------------------------------------ */

test("scorecard uses one shared scale and stacks cached vs net-new", () => {
  const comparison = {
    main: { totalTokens: 1_000, cachedTokens: 400, uncachedInputTokens: 500, outputTokens: 100, cacheHitRate: 44.4, calls: 3, hasData: true },
    subagents: { totalTokens: 500, cachedTokens: 100, uncachedInputTokens: 350, outputTokens: 50, cacheHitRate: 22.2, jobCount: 4, toolCalls: 19, hasData: true },
  };
  assert.equal(comparisonScaleMax(comparison), 1_000);
  const main = stackedBarGeometry(comparison.main, 1_000);
  const sub = stackedBarGeometry(comparison.subagents, 1_000);
  assert.equal(main.totalPct, 100);
  assert.equal(sub.totalPct, 50);
  assert.equal(main.cachedSharePct, 40);
  assert.equal(main.netSharePct, 60);
  assert.equal(sub.cachedSharePct, 20);
  assert.equal(sub.netSharePct, 80);
  assert.equal(formatCompactTokens(128_000), "128k");
  assert.equal(formatCompactTokens(1_250_000), "1.3M");

  const markup = renderScorecardHtml(comparison);
  assert.match(markup, /data-score-row="brain"/);
  assert.match(markup, /data-score-row="subagents"/);
  assert.match(markup, /width:\s*50\.000%/);
  assert.match(markup, /4 个子代理 · 19 次工具/);
  assert.match(markup, /3 轮对话 · 派发 4 次子代理/);
  assert.equal((markup.match(/class="gi-dual-track"/g) ?? []).length, 2);
  assert.equal((markup.match(/class="gi-dual-head"/g) ?? []).length, 2);
});

test("empty scorecard is graceful in both languages", () => {
  const empty = {
    main: { totalTokens: 0, cachedTokens: 0, uncachedInputTokens: 0, outputTokens: 0, cacheHitRate: null, calls: 0, hasData: false },
    subagents: { totalTokens: 0, cachedTokens: 0, uncachedInputTokens: 0, outputTokens: 0, cacheHitRate: null, jobCount: 0, toolCalls: 0, hasData: false },
  };
  setLanguage("zh");
  assert.match(renderScorecardHtml(empty), /等待首个任务/);
  setLanguage("en");
  assert.match(renderScorecardHtml(empty), /Waiting for first task/);
  setLanguage("auto");
});

/* ------------------------------------------------------------------ *
 * 2. Two-tier Star Map
 * ------------------------------------------------------------------ */

function settledNodes(count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: `done-${index}`, tier: "settled" as const }));
}

test("star map classifies brain, active, unresolved alert and resolved failure", () => {
  assert.equal(starTierFor({ id: "brain", jobId: "" }), "brain");
  assert.equal(starTierFor({ id: "run", jobId: "j1", status: "running", tone: "run" }), "active");
  assert.equal(
    starTierFor({ id: "alert", jobId: "j2", status: "failed", tone: "fail", attention: { active: true } }),
    "alert",
  );
  assert.equal(
    starTierFor({ id: "fixed", jobId: "j3", status: "failed", tone: "fail", attention: { active: false, resolved: true } }),
    "settled",
  );
  assert.equal(starTierFor({ id: "done", jobId: "j4", status: "completed", tone: "pass" }), "settled");
  assert.equal(starTierFor({ id: "cancel", jobId: "j5", status: "cancelled", tone: "queued" }), "settled");
  assert.equal(STAR_ALERT_SIZE, Math.round(STAR_ACTIVE_SIZE * 0.72));
});

test("star map keeps every settled gem in a tidy multi-row grid without clipping", () => {
  for (const width of [440, 760]) {
    const layout = computeStarMapLayout({
      width,
      brain: { id: "brain", tier: "brain" },
      active: Array.from({ length: 5 }, (_, index) => ({ id: `run-${index}`, tier: "active" as const })),
      alerts: [
        { id: "alert-1", tier: "alert" as const },
        { id: "alert-2", tier: "alert" as const },
      ],
      settled: settledNodes(50),
    });
    assert.equal(layout.nodes.filter((node) => node.tier === "settled").length, 50);
    assert.equal(layout.cluster, null, "the 早期已完成 collapse pill is gone");
    assert.equal(layout.overflow.length, 0);
    assert.ok(layout.gemRows >= 5, "50 gems wrap into multiple rows");
    assert.equal(layout.gemColumns, 12);
    assert.ok(layout.settledBottom > layout.settledTop);
    assert.equal(starLayoutStaysInside(layout), true, `clipping at ${width}px`);
    assert.ok(layout.safe.left >= 14 && layout.width - layout.safe.right >= 14);
    assert.ok(layout.height - layout.safe.bottom >= 14);
    for (const node of layout.nodes) {
      assert.ok(node.bounds.left >= layout.safe.left);
      assert.ok(node.bounds.right <= layout.safe.right);
      assert.ok(node.bounds.top >= layout.safe.top);
      assert.ok(node.bounds.bottom <= layout.safe.bottom);
    }
  }
});

test("star map gives unresolved alerts a medium orb on the primary stage", () => {
  const layout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [{ id: "run", tier: "active" }],
    alerts: [{ id: "alert", tier: "alert" }],
  });
  const alert = layout.nodes.find((node) => node.id === "alert");
  const active = layout.nodes.find((node) => node.id === "run");
  assert.ok(alert && active);
  assert.ok(alert.size < active.size, "alert orb must be smaller than an active orb");
  assert.ok(alert.y <= layout.primaryBottom);
  assert.ok(layout.settledTop >= layout.primaryBottom);
});

test("star map keeps the Brain (with its context badge) clear of every primary orb at 440px and 760px", () => {
  const overlaps = (a: { bounds: { left: number; right: number; top: number; bottom: number } }, b: typeof a): boolean =>
    !(
      a.bounds.right <= b.bounds.left ||
      b.bounds.right <= a.bounds.left ||
      a.bounds.bottom <= b.bounds.top ||
      b.bounds.bottom <= a.bounds.top
    );

  for (const width of [440, 760]) {
    const layout = computeStarMapLayout({
      width,
      brain: { id: "brain", tier: "brain" },
      active: Array.from({ length: 3 }, (_, index) => ({ id: `run-${index}`, tier: "active" as const })),
      alerts: [{ id: "alert-1", tier: "alert" as const }],
      settled: settledNodes(8),
    });
    const brain = layout.nodes.find((node) => node.id === "brain");
    const primary = layout.nodes.filter((node) => node.tier === "active" || node.tier === "alert");
    assert.ok(brain, `brain missing at ${width}px`);
    assert.equal(primary.length, 4, `primary orbs missing at ${width}px`);
    assert.ok(Math.abs(brain.x - width / 2) <= 0.5, "Brain must be centered horizontally");
    assert.ok(layout.height >= STAR_ACTIVE_MIN_HEIGHT, "Star Map must use vertical breathing room");
    assert.ok(
      brain.bounds.bottom - (brain.y + brain.size / 2) >= 20,
      "Brain bounds must reserve room for the context badge",
    );

    for (const node of primary) {
      assert.equal(overlaps(brain, node), false, `Brain overlaps ${node.id} at ${width}px`);
      assert.ok(
        node.bounds.top >= brain.bounds.bottom,
        `primary orb ${node.id} must sit below the Brain badge at ${width}px`,
      );
      const distance = Math.hypot(node.x - brain.x, node.y - brain.y);
      assert.ok(
        distance >= brain.size / 2 + node.size / 2 + 24,
        `${node.id} is only ${distance.toFixed(1)}px from the Brain at ${width}px`,
      );
      for (const field of ["left", "right", "top", "bottom"] as const) {
        const value = node.bounds[field];
        if (field === "left") assert.ok(value >= layout.safe.left, `${node.id} left edge at ${width}px`);
        if (field === "right") assert.ok(value <= layout.safe.right, `${node.id} right edge at ${width}px`);
        if (field === "top") assert.ok(value >= layout.safe.top, `${node.id} top edge at ${width}px`);
        if (field === "bottom") assert.ok(value <= layout.safe.bottom, `${node.id} bottom edge at ${width}px`);
      }
    }

    for (let left = 0; left < primary.length; left += 1) {
      for (let right = left + 1; right < primary.length; right += 1) {
        const a = primary[left] as (typeof primary)[number];
        const b = primary[right] as (typeof primary)[number];
        assert.equal(overlaps(a, b), false, `${a.id} overlaps ${b.id} at ${width}px`);
        assert.ok(
          Math.hypot(a.x - b.x, a.y - b.y) >= a.size / 2 + b.size / 2 + 24,
          `primary orbs ${a.id}/${b.id} are too close at ${width}px`,
        );
      }
    }
  }

  assert.equal(STAR_BRAIN_SIZE, 68);
  assert.equal(STAR_ACTIVE_SIZE, 58);
});

/* ------------------------------------------------------------------ *
 * 3. Execution Graph lanes + accordion
 * ------------------------------------------------------------------ */

test("git graph keeps lane 0 as trunk, reuses lanes and merges settled branches", async () => {
  const state = await fixtureState();
  const assignment = assignGraphLanes(state.nodes, state.edges);
  const brain = assignment.byId.get("brain");
  assert.equal(brain?.lane, 0);
  assert.equal(assignment.laneCount, Math.max(...assignment.nodes.map((node) => node.lane)) + 1);
  assert.ok(assignment.nodes.filter((node) => node.id !== "brain").every((node) => node.lane >= 1));
  assert.ok(assignment.links.some((link) => link.from === "brain" && link.kind === "spawn"));
  assert.ok(assignment.nodes.some((node) => node.alert));
  assert.ok(assignment.nodes.some((node) => node.resolvedFailure));

  const base = {
    vendor: "dsh" as const,
    provider: "deepseek" as const,
    orbState: "completed" as const,
    status: "completed",
    attention: { active: false, code: "", sourceJobId: "", resolved: false, resolvedBy: "", resolvedByJobId: "", resolvedAt: null },
    dependsOn: [], createdAt: 0, startedAt: 0, finishedAt: 10, endedAt: 10, batchId: "b",
    attemptCount: 1, attempts: [], activity: "", summary: "", note: "", review: null, files: [], logTail: [],
    col: 1 as const, row: 0, elapsedSec: 10, tokens: 0, cacheHit: null, effectiveCwd: "", projectRoot: "", diffStat: "",
    title: "root", subtitle: "", model: "", pill: "", tone: "pass" as const, jobId: "j",
    failure_code: null, failure_duration_sec: null, failure_touched_files: false, failure_detail: null,
  };
  const synthetic = assignGraphLanes(
    [
      { ...base, id: "brain", jobId: "", status: "idle", tone: "queued" as const, col: 0 as const },
      { ...base, id: "a", jobId: "a" },
      { ...base, id: "b", jobId: "b", startedAt: 20, finishedAt: 30, endedAt: 30, createdAt: 20, dependsOn: [] },
    ],
    [],
  );
  assert.ok(
    synthetic.links.some((link) => link.kind === "merge" && link.from === "a"),
    "terminal leaf roots merge back into the trunk",
  );
});

test("dynamic row heights keep the trunk continuous and branch spans exact", () => {
  const base = new Set<string>();
  assert.deepEqual([...toggleAccordion(base, "a")], ["a"]);
  assert.deepEqual([...toggleAccordion(toggleAccordion(base, "a"), "a")], []);
  // Newest-at-top: c is the newest leaf, a the oldest root.
  const rows = [
    { id: "c", top: 0, height: 34 },
    { id: "b", top: 34, height: 92 },
    { id: "a", top: 126, height: 34 },
  ];
  const assignment = {
    nodes: [
      { id: "a", lane: 0, parentIds: [], colorIndex: 0 },
      { id: "b", lane: 1, parentIds: ["a"], colorIndex: 1 },
      { id: "c", lane: 2, parentIds: ["b"], colorIndex: 2 },
    ],
  } as unknown as Pick<GraphLaneAssignment, "nodes">;
  const segments = laneSegments(rows, assignment);
  const trunk = segments.filter((segment) => segment.kind === "trunk");
  assert.equal(trunk.length, 1, "the trunk is one continuous spine");
  // No brain row in this synthetic stack: lane 0 belongs to root `a`, so the
  // trunk spans the topmost task center down to the oldest root's center.
  assert.equal(trunk[0]?.top, 17);
  assert.equal(trunk[0]?.bottom, 143);
  const laneOne = segments.filter((segment) => segment.lane === 1);
  const laneTwo = segments.filter((segment) => segment.lane === 2);
  // Upward flow: each branch segment runs from the child dot up to its parent.
  assert.deepEqual(laneOne, [{ lane: 1, top: 57, bottom: 131, kind: "branch", colorIndex: 1 }]);
  assert.deepEqual(laneTwo, [{ lane: 2, top: 17, bottom: 45, kind: "branch", colorIndex: 2 }]);
});

test("git graph child lane segments never span outside their branch lifetime", async () => {
  const state = await fixtureState();
  const assignment = assignGraphLanes(state.nodes, state.edges);
  const rowById = new Map(
    state.nodes.map((node, index) => [node.id, { id: node.id, top: index * 40, height: 40 }]),
  );
  const rows = [...rowById.values()];
  const totalHeight = rows.length * 40;
  const centerY = (row: GraphRowMetrics): number => graphRowCenterY(row);
  const originByChild = new Map(
    assignment.nodes.map((node) => [node.id, branchOrigin(node, assignment.byId, rowById)]),
  );
  const branchStart = (node: (typeof assignment.nodes)[number]): number => {
    const origin = originByChild.get(node.id);
    return origin ? origin.parentY + origin.elbow : 0;
  };
  const segments = laneSegments(rows, assignment);

  const trunk = segments.filter((segment) => segment.kind === "trunk");
  assert.equal(trunk.length, 1);
  const brainRow = rowById.get("brain");
  assert.ok(brainRow, "the live fixture includes the brain row");
  const brainY = centerY(brainRow!);
  assert.equal(trunk[0]?.bottom, brainY, "trunk stops exactly at the Main-session dot");
  assert.ok((trunk[0]?.top ?? 0) >= 0);
  assert.ok((trunk[0]?.top ?? 0) <= brainY);

  const branch = segments.filter((segment) => segment.kind === "branch");
  assert.ok(branch.length > 0, "child branches must still draw while alive");

  const expected: Array<{ lane: number; top: number; bottom: number }> = [];
  for (const node of assignment.nodes) {
    if (node.lane === 0) continue;
    // A fan-in join deliberately has no owned lane above its dot: every parent
    // draws a full converging curve instead of a vertical stub.
    if (node.fanIn) continue;
    const row = rowById.get(node.id);
    if (!row) continue;
    const start = branchStart(node);
    const end = centerY(row);
    if (end - start > 0.5) expected.push({ lane: node.lane, top: start, bottom: end });
  }
  assert.equal(branch.length, expected.length);
  for (const segment of branch) {
    assert.ok(
      expected.some(
        (span) =>
          span.lane === segment.lane &&
          Math.abs(span.top - segment.top) < 0.01 &&
          Math.abs(span.bottom - segment.bottom) < 0.01,
      ),
      `lane ${segment.lane} segment ${segment.top}-${segment.bottom} escapes its branch lifetime`,
    );
    // A full-height child bar is the "guitar string" defect.
    assert.ok(segment.top > 0, `lane ${segment.lane} starts above its branch-out row`);
    assert.ok(segment.bottom < totalHeight, `lane ${segment.lane} runs past its last live row`);
    for (const row of rows) {
      const y = centerY(row);
      if (y < segment.top - 0.01 || y > segment.bottom + 0.01) continue;
      const alive = assignment.nodes.some((node) => {
        if (node.lane !== segment.lane) return false;
        const nodeRow = rowById.get(node.id);
        if (!nodeRow) return false;
        return y >= branchStart(node) - 0.01 && y <= centerY(nodeRow) + 0.01;
      });
      assert.ok(alive, `lane ${segment.lane} is drawn at row ${row.id} while the branch is dead`);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 4. Popover hover/pin, no jump scrolling
 * ------------------------------------------------------------------ */

test("orb popover uses a 150ms hover intent delay", () => {
  assert.equal(HOVER_INTENT_MS, 150);
});

/* ------------------------------------------------------------------ *
 * 5. Settings + i18n
 * ------------------------------------------------------------------ */

test("settings exposes every section and switches zh/en live", async () => {
  const state = await fixtureState();
  setLanguage("zh");
  const zh = renderSettingsHtml(state);
  for (const key of SETTINGS_SECTION_KEYS) assert.ok(key.length > 0);
  assert.equal((zh.match(/class="gi-settings-section"/g) ?? []).length, SETTINGS_SECTION_KEYS.length);
  assert.match(zh, /编排与执行器/);
  assert.doesNotMatch(zh, /DSH 推理强度/);
  assert.doesNotMatch(zh, /data-effort="dsh"/);
  assert.doesNotMatch(zh, /调度粒度/);
  assert.doesNotMatch(zh, /data-gran-opt/);
  assert.match(zh, /会话默认模式/);
  assert.match(zh, /data-session-activation-mode="opt_in"/);
  assert.match(zh, /data-session-activation-mode="always_on"/);
  assert.doesNotMatch(zh, /data-setting="strict-delegate"/);
  assert.doesNotMatch(zh, /data-setting="poll-guard"/);
  assert.match(zh, /<details class="gi-settings-advanced" data-settings-advanced(?:="(?:true)?")?>/);
  assert.match(zh, /维护与诊断/);
  assert.match(zh, /data-reset-defaults/);
  assert.match(zh, /本地 Agent 状态/);
  assert.match(zh, /data-executor-toggle="dsh"/);
  assert.match(zh, /data-cleanup/);
  assert.match(zh, /data-copy-diagnostics/);
  assert.doesNotMatch(zh, /data-health-executor=/);
  assert.doesNotMatch(zh, /<details class="gi-health-details">/);
  assert.match(zh, /界面语言/);
  assert.doesNotMatch(zh, /data-appearance-auto/);
  assert.doesNotMatch(zh, /data-range="warn"/);
  assert.doesNotMatch(zh, /data-range="critical"/);
  assert.doesNotMatch(zh, /data-setting="ttl"/);
  assert.match(zh, /data-probe/);
  assert.match(zh, /data-language="auto"/);
  assert.doesNotMatch(zh, /data-setting="developer-tools"/);
  assert.match(zh, /左侧会话标题/);
  assert.match(zh, /data-setting="sidebar-title"/);
  assert.doesNotMatch(zh, /data-sidebar-mode=/);
  assert.match(zh, /role="switch"[^>]*aria-checked="true"/);
  assert.match(zh, /gi-settings-secondary/);
  assert.equal((zh.match(/>✓ 默认</g) ?? []).length, 1, "only the active executor gets the filled default badge");
  assert.equal((zh.match(/>设为默认</g) ?? []).length, 2, "the other available executors get a Set-default action");

  setLanguage("en");
  assert.equal(t("settings.title"), "Settings");
  const en = renderSettingsHtml(state);
  assert.match(en, /Orchestration &amp; Executors/);
  assert.doesNotMatch(en, /DSH Reasoning Effort/);
  assert.doesNotMatch(en, /data-effort="explorer"/);
  assert.match(en, /Default Session Mode/);
  assert.match(en, /Maintenance &amp; Diagnostics/);
  assert.doesNotMatch(en, /Delegation granularity/);
  assert.match(en, /Local agents/);
  assert.match(en, /Copy diagnostics/);
  assert.match(en, /Clean up/);
  assert.match(en, /Language/);
  assert.match(en, /Sidebar Conversation Titles/);
  assert.doesNotMatch(en, /Developer Tools/);
  assert.match(en, /Re-check/);
  setLanguage("auto");
});

test("environment card renders doctor health and copies sanitized diagnostics", async () => {
  const state = await fixtureState();
  assert.ok(state.doctor, "fixture must include realistic doctor data");
  setLanguage("zh");
  const zh = renderSettingsHtml(state);
  assert.match(zh, /维护与诊断/);
  assert.match(zh, /data-health-row="0"/);
  assert.doesNotMatch(zh, /data-health-executor=/);
  assert.match(zh, /孤儿工作树/);
  setLanguage("en");
  const en = renderSettingsHtml(state);
  assert.match(en, /Maintenance &amp; Diagnostics/);
  assert.match(en, /orphan worktrees/);
  assert.match(en, /data-copy-diagnostics/);
  assert.match(en, /data-cleanup/);

  const report = formatSanitizedDiagnostics(state.doctor, {
    version: "0.2.0",
    git_sha: "deadbeef",
    built_at: "2026-11-29T09:30:00Z",
    build_id: "fixture",
  });
  assert.match(report, /## Brawn Environment Diagnostics/);
  assert.match(report, /Platform/);
  assert.match(report, /Orphan worktrees/);
  assert.doesNotMatch(report, /alice|csrf|api[_-]?key/i);
  setLanguage("auto");
});


test("environment card escapes hostile doctor fields and disables cleanup while busy", async () => {
  const state = await fixtureState();
  assert.ok(state.doctor);
  setLanguage("en");
  try {
    const hostile = {
      ...state.doctor,
      platform: "<img src=x onerror=alert(1)>",
      arch: "\"><script>alert(2)</script>",
      wake_detail: "<svg onload=alert(3)>",
      executors: [
        {
          name: "dsh" as const,
          available: true,
          version: "<b onmouseover=alert(4)>",
          path_redacted: "<iframe src=javascript:alert(5)>",
        },
      ],
    };
    const html = renderSettingsHtml({ ...state, doctor: hostile });
    assert.doesNotMatch(html, /<img src=x|<script>alert|<svg onload|<b onmouseover|<iframe src=javascript/);
    assert.match(html, /&lt;img src=x/);
    assert.match(html, /&lt;svg onload/);

    const busy = renderSettingsHtml(state, "", null, { cleanupBusy: true });
    assert.match(busy, /data-cleanup(?:="(?:true)?")? disabled/);
    assert.match(busy, /Cleaning…/);
  } finally {
    setLanguage("auto");
  }
});

test("auto language follows host locale then falls back to zh for Chinese", () => {
  i18n.setHostLocale("en-US");
  assert.equal(i18n.setLanguage("auto"), "en");
  i18n.setHostLocale("zh-CN");
  assert.equal(i18n.setLanguage("auto"), "zh");
  assert.equal(resolveLanguage("auto", null, "zh-CN"), "zh");
  assert.equal(resolveLanguage("auto", null, "en-US"), "en");
  assert.equal(resolveLanguage("auto", "zh-TW", "en-US"), "zh");
  assert.equal(i18n.setLanguage("en"), "en");
  assert.equal(i18n.setLanguage("zh"), "zh");
  i18n.setHostLocale(null);
  setLanguage("auto");
});

/* ------------------------------------------------------------------ *
 * 6. Native file URI + host request
 * ------------------------------------------------------------------ */

test("toggle-aux-pane file URIs join cwd and encode every segment", () => {
  assert.equal(
    buildFileUri("src/ledger/refund.ts", "/workspace/acme-pay"),
    "file:///workspace/acme-pay/src/ledger/refund.ts",
  );
  assert.equal(
    buildFileUri("src/a b#c?.ts", "/workspace/acme pay/"),
    "file:///workspace/acme%20pay/src/a%20b%23c%3F.ts",
  );
  assert.equal(buildFileUri("/tmp/绝对 路径.ts"), "file:///tmp/%E7%BB%9D%E5%AF%B9%20%E8%B7%AF%E5%BE%84.ts");
  assert.equal(buildFileUri("C:\\work\\a b.ts", null), "file:///C:/work/a%20b.ts");
  assert.equal(buildFileUri("", "/workspace"), null);
  assert.equal(buildFileUri("src/a.ts", ""), "file:///src/a.ts");
  // Traversal may clean inside the project but must never escape it.
  assert.equal(buildFileUri("../outside.ts", "/workspace/acme-pay"), null);
  assert.equal(buildFileUri("src/../../outside.ts", "/workspace/acme-pay"), null);
  assert.equal(buildFileUri("/../../etc/passwd"), null);
  assert.equal(buildFileUri("src/../inside.ts", "/workspace/acme-pay"), "file:///workspace/acme-pay/inside.ts");
  // Only valid, local, fully encoded file:/// URIs leave this helper.
  assert.equal(buildFileUri("file:///tmp/a%20b%23c%3F.ts"), "file:///tmp/a%20b%23c%3F.ts");
  assert.equal(buildFileUri("file://relative/path.ts"), null);
  assert.equal(buildFileUri("https://example.com/a.ts"), null);
  assert.equal(isMethodNotFound({ code: -32601 }), true);
  assert.equal(isMethodNotFound("method not found"), true);
  assert.equal(isMethodNotFound(new Error("boom")), false);
});

/* ------------------------------------------------------------------ *
 * 7. Contract payload
 * ------------------------------------------------------------------ */

test("contract preserves settings, executors, attention, cwd and comparison", async () => {
  const state = await fixtureState();
  assert.equal(state.granularity, "balanced");
  assert.equal(state.settings.sessionActivationMode, "opt_in");
  assert.equal(state.settings.defaultExecutor, "dsh");
  assert.equal(state.settings.sidebarTitleStatus, true);
  assert.equal(state.context.ttlWarningEnabled, true);
  assert.equal(state.executors.length, 3);
  assert.equal(state.attentionOpenCount, 1);
  const alert = state.nodes.find((node) => node.id === "claude-3104-d4");
  assert.equal(alert?.attention.active, true);
  assert.equal(alert?.effectiveCwd, "/workspace/acme-pay");
  const resolved = state.nodes.find((node) => node.id === "codex-3101-a1");
  assert.equal(resolved?.attention.resolved, true);
  assert.equal(resolved?.attention.resolvedBy, "downstream");
  assert.ok(state.scorecard.comparison.main.totalTokens > 0);
  assert.ok(state.scorecard.comparison.subagents.totalTokens > 0);
  assert.ok(state.context.buckets.length > 0);
  assert.ok(state.context.totalUsedTokens > 0);
  assert.ok(state.context.ttlWindowSec >= 60);
});
})();

(() => {
// Cockpit view: brain palettes, Developer Tools gating,
// the settled micro-gem grid, dependency lineage, and true
// fork/merge Git Graph geometry.
/// <reference lib="dom" />



async function fixtureState(scenario = "v5_showcase") {
  const { createFixtureResponder } = await import(pathToFileURL(path.resolve("ui/dev/fixtures.mjs")).href);
  const respond = createFixtureResponder();
  const response = respond(scenario, "side_panel", "app_job_action", { action: "get_cockpit_state" });
  return {
    state: normalizeCockpitState(response.structuredContent) as CockpitState,
    respond,
  };
}

/** HSL hue in degrees, used to prove idle never sneaks back to amber/gold. */
function hue(hex: string): number {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/* ------------------------------------------------------------------ *
 * 1. Brain Orb palette mapping
 * ------------------------------------------------------------------ */

test("brain palette is silver/indigo/amber/crimson with no amber in idle", () => {
  const idleHue = hue(BRAIN_STATE_PALETTES.idle.hue);
  assert.ok(idleHue < 25 || idleHue > 180, `idle hue ${idleHue} must be cool silver/slate`);
  assert.ok(hue(BRAIN_STATE_PALETTES.working.hue) >= 220 && hue(BRAIN_STATE_PALETTES.working.hue) <= 280);
  assert.ok(hue(BRAIN_STATE_PALETTES.warning.hue) >= 20 && hue(BRAIN_STATE_PALETTES.warning.hue) <= 60);
  const errorHue = hue(BRAIN_STATE_PALETTES.error.hue);
  assert.ok(errorHue <= 25 || errorHue >= 330, `error hue ${errorHue} must be crimson`);

  assert.equal(brainOrbState("IDLE"), "idle");
  assert.equal(brainOrbState("working"), "working");
  assert.equal(brainOrbState("bogus"), "idle");
  assert.equal(brainOrbPalette("warning").state, "warning");
});

test("fixture brain states normalize to idle/working/warning/error", async () => {
  for (const state of ["idle", "working", "warning", "error"] as const) {
    const { state: cockpit } = await fixtureState(`v5_brain_${state}`);
    assert.equal(cockpit.brain.state, state);
    assert.equal(cockpit.brain.active_subagents, cockpit.brain.activeSubagents);
  }
  const { state: cockpit } = await fixtureState("v5_showcase");
  const settledNode = cockpit.nodes.find((node) => node.id === "v5-hist-02");
  assert.deepEqual(settledNode?.dependsOn, ["v5-hist-01"]);
  assert.equal(settledNode?.batchId, "wave-1");
  assert.ok((settledNode?.startedAt ?? 0) > 0);
  assert.ok((settledNode?.endedAt ?? 0) > (settledNode?.startedAt ?? 0));
  assert.ok((settledNode?.createdAt ?? 0) > 0);

  const derived = normalizeBrain(
    {},
    {
      lifecycle: "running",
      activeSubagents: 2,
      usedPct: 10,
      warnPct: 60,
      ttlRisk: false,
      pendingCount: 0,
      attentionOpenCount: 0,
    },
  );
  assert.equal(derived.state, "working");
  const override = normalizeBrain(
    { brain: { state: "idle", brain_active: false, active_subagents: 1 } },
    {
      lifecycle: "idle",
      activeSubagents: 0,
      usedPct: 10,
      warnPct: 60,
      ttlRisk: false,
      pendingCount: 0,
      attentionOpenCount: 0,
    },
  );
  assert.equal(
    override.state,
    "idle",
    "active subagents must never be reported as the Main Brain working",
  );
  assert.equal(override.subagent_active, true);
  assert.equal(override.brain_active, false);
});

/* ------------------------------------------------------------------ *
 * 2. Chinese/English dictionary parity
 * ------------------------------------------------------------------ */

test("zh and en dictionaries keep 100% key parity and natural English", () => {
  assert.deepEqual(Object.keys(ZH).sort(), Object.keys(EN).sort());

  // Language names are the only intentional CJK values in the English copy.
  const allowedCjkKeys = new Set(["settings.language.zh"]);
  for (const [key, value] of Object.entries(EN)) {
    if (allowedCjkKeys.has(key)) continue;
    assert.doesNotMatch(
      value,
      /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u,
      `EN["${key}"] must not contain CJK characters: ${value}`,
    );
  }

  setLanguage("en");
  assert.equal(t("star.settledCount", { n: 27 }), "Settled · 27");
  assert.equal(t("star.settledMore", { n: 105 }), "+105");
  assert.equal(t("star.settledExpandTitle", { n: 105 }), "Show 105 more settled tasks");
  assert.equal(t("star.settledCollapse"), "Collapse");
  assert.equal(t("star.settledCollapseTitle", { n: 16 }), "Show only the 16 most recent settled tasks");
  assert.equal(t("graph.title"), "Execution graph");
  assert.equal(t("graph.brainWorking"), "Brain · Working");
  setLanguage("zh");
  assert.equal(t("star.settledCount", { n: 121 }), "已沉淀 · 121");
  assert.equal(t("star.settledMore", { n: 105 }), "+105");
  assert.equal(t("star.settledExpandTitle", { n: 105 }), "展开其余 105 个已沉淀任务");
  assert.equal(t("star.settledCollapse"), "收起");
  assert.equal(t("star.settledCollapseTitle", { n: 16 }), "仅显示最近 16 个已沉淀任务");
  setLanguage("auto");
});

/* ------------------------------------------------------------------ *
 * 4. Full settled micro-gem grid and graph navigation
 * ------------------------------------------------------------------ */

test("all settled tasks render as a wrapped 12-column gem grid", async () => {
  const { state } = await fixtureState();
  const settledNodes = state.nodes.filter((node) => node.id !== "brain").filter((node) =>
    node.attention.resolved === true ||
    /^(completed|succeeded|success|done|cancelled|canceled|archived)$/.test((node.status || "").toLowerCase()),
  );
  assert.ok(settledNodes.length >= 20, "history fixture must exercise the full grid");
  assert.ok(settledNodes.some((node) => node.attention.resolvedBy === "superseded"));
  assert.ok(settledNodes.some((node) => node.attention.resolvedBy === "dismissed"));
  assert.ok(settledNodes.some((node) => node.attention.resolvedBy === "retry"));
  assert.ok(settledNodes.some((node) => node.attention.resolvedBy === "downstream"));

  const settled = Array.from({ length: 31 }, (_, index) => ({
    id: `settled-${index}`,
    tier: "settled" as const,
  }));
  const layout: StarMapLayout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [{ id: "run", tier: "active" }],
    settled,
  });
  const gems = layout.nodes.filter((node) => node.tier === "settled");
  assert.equal(gems.length, 31, "every settled task must be rendered, never collapsed");
  assert.equal(layout.cluster, null);
  assert.equal(layout.overflow.length, 0);
  assert.equal(layout.gemColumns, 12);
  assert.equal(layout.gemRows, 3);
  assert.ok(layout.height >= STAR_ACTIVE_MIN_HEIGHT);
  assert.equal(layout.height, Math.ceil(layout.settledBottom + layout.margin));
  assert.ok(gems.every((gem) => gem.size === STAR_GEM_SIZE));
  assert.equal(starLayoutStaysInside(layout), true);
  const rowTops = [...new Set(gems.map((gem) => Math.round(gem.y)))];
  assert.equal(rowTops.length, 3, "gems align into clean rows");

  // Trailing orb slot shares exact grid geometry across widths and grows height when wrapping.
  for (const width of [220, 280, 440]) {
    const cols = starSettledGemColumns(width);
    const collapsed = computeStarMapLayout({
      width,
      brain: { id: "brain", tier: "brain" },
      settled: Array.from({ length: cols * 2 - 1 }, (_, i) => ({
        id: `c-${i}`,
        tier: "settled" as const,
      })),
      settledTrailingSlot: true,
    });
    assert.equal(collapsed.gemColumns, cols);
    assert.equal(collapsed.gemRows, 2);
    assert.ok(collapsed.settledTrailingOrb);
    assert.equal(collapsed.settledTrailingOrb.row, 1);
    assert.equal(collapsed.settledTrailingOrb.column, cols - 1);
    assert.equal(starLayoutStaysInside(collapsed), true, `trailing +N orb clips at ${width}px`);

    // Exact full-row boundary + collapse orb wraps cleanly onto row 2 col 0 without clipping.
    const wrapped = computeStarMapLayout({
      width,
      brain: { id: "brain", tier: "brain" },
      settled: Array.from({ length: cols * 2 }, (_, i) => ({
        id: `w-${i}`,
        tier: "settled" as const,
      })),
      settledTrailingSlot: true,
    });
    assert.equal(wrapped.gemRows, 3);
    assert.ok(wrapped.settledTrailingOrb);
    assert.equal(wrapped.settledTrailingOrb.row, 2);
    assert.equal(wrapped.settledTrailingOrb.column, 0);
    assert.equal(starLayoutStaysInside(wrapped), true, `wrapped collapse orb clips at ${width}px`);
  }
});

/* ------------------------------------------------------------------ *
 * 6. Git Graph fork + solid merge-back
 * ------------------------------------------------------------------ */

function node(id: string, start: number, end: number | null, deps: string[] = []): CockpitNode {
  const active = end === null;
  return {
    id,
    title: id,
    subtitle: "",
    vendor: "dsh",
    provider: "deepseek",
    model: "",
    orbState: active ? "executing" : "completed",
    tone: active ? "run" : "pass",
    pill: "",
    col: 1,
    row: 0,
    jobId: id,
    status: active ? "running" : "completed",
    diffStat: "",
    elapsedSec: end === null ? 0 : end - start,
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
    dependsOn: deps,
    createdAt: start,
    startedAt: start,
    finishedAt: end,
    endedAt: end,
    batchId: "b",
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
  };
}

test("Git Graph forks roots near their own row, staggers lanes and merges leaves", () => {
  const brain = { ...node("brain", 0, null), status: "idle", tone: "queued" as const, orbState: "queued" as const };
  const a = node("a", 0, 10);
  const b = node("b", 40, 50);
  const e = node("e", 5, 15);
  const c = node("c", 10, 20, ["a"]);
  const d = node("d", 25, 35, ["c"]);
  const assignment = assignGraphLanes([brain, a, b, e, c, d], []);
  const byId = assignment.byId;
  assert.equal(byId.get("a")?.lane, 1);
  assert.equal(byId.get("b")?.lane, 3, "consecutive independent roots stagger across lanes a/e/b");
  assert.notEqual(byId.get("e")?.lane, 1, "overlapping roots occupy parallel lanes");
  assert.notEqual(byId.get("b")?.lane, byId.get("a")?.lane, "independent tasks never share the same track");
  assert.notEqual(byId.get("b")?.colorIndex, byId.get("a")?.colorIndex, "independent tasks get distinct branch colors");
  assert.equal(byId.get("c")?.lane, byId.get("a")?.lane, "depends_on child continues on the same lane");
  assert.equal(byId.get("c")?.colorIndex, byId.get("a")?.colorIndex, "causal continuation keeps the lineage color");
  assert.equal(byId.get("a")?.origin, "trunk");
  assert.equal(byId.get("b")?.origin, "trunk");

  const bRow = { id: "b", top: 120, height: 34 };
  const origin = branchOrigin(byId.get("b") as GraphLaneNode, byId, new Map([["b", bRow]]));
  assert.ok(origin);
  // The branch lane starts at the node center: the upward fork curve owns the
  // whole vertical span below it, so no stub is drawn over the curve.
  assert.equal(origin?.parentY, 137, "branch lane starts at the first node's center");
  assert.equal(origin?.parentId, null);
  const forkFrom = rootForkFromY(bRow, new Map([["b", bRow]]));
  assert.ok(forkFrom > 137, "the fork curve starts below the node center");
  assert.ok(forkFrom - 137 >= GRAPH_TRUNK_FORK_MIN_SPAN, "the fork rises a visible span");

  // A hands off to C on the same lane; D is the terminal leaf and merges back.
  assert.equal(byId.get("a")?.merge, false);
  assert.equal(byId.get("a")?.handoff, true);
  assert.equal(byId.get("d")?.merge, true);
  const merges = assignment.links.filter((link) => link.kind === "merge");
  assert.ok(merges.some((link) => link.from === "d" && link.toLane === 0));
  assert.ok(!merges.some((link) => link.from === "c"), "same-lane handoff does not merge back early");

  // Metrics follow the rendered newest-at-top row order.
  const rows = assignment.nodes.map((item, index) => ({
    id: item.id,
    top: index * 40,
    height: 40,
  }));
  const segments = laneSegments(rows, assignment);
  assert.equal(segments.filter((segment) => segment.kind === "trunk").length, 1);
  assert.ok(segments.some((segment) => segment.lane === 1 && segment.kind === "branch"));
  const bFork = branchOrigin(byId.get("b") as GraphLaneNode, byId, new Map(rows.map((row) => [row.id, row])));
  const bRowMetrics = rows.find((row) => row.id === "b");
  assert.ok(bFork);
  assert.equal(bFork?.parentY, graphRowCenterY(bRowMetrics as (typeof rows)[number]), "lane starts at the node center");
  const curveStart = rootForkFromY(bRowMetrics as (typeof rows)[number], new Map(rows.map((row) => [row.id, row])));
  assert.ok(curveStart > bFork!.parentY, "the fork curve starts below the node center");
  assert.ok(curveStart >= 0);
});

test("Git Graph renders newest-at-top while a child stays above every parent", () => {
  const brain = { ...node("brain", 0, null), status: "idle", tone: "queued" as const, orbState: "queued" as const };
  const early = node("early", 0, 10);
  const lateDependency = node("late-dependency", 30, 40);
  const child = node("child", 20, 50, ["late-dependency"]);
  const assignment = assignGraphLanes([brain, child, lateDependency, early], []);
  const rows = assignment.nodes.map((item) => item.id);
  assert.equal(rows[rows.length - 1], "brain", "Main session sits at the very bottom");
  assert.equal(assignment.byId.get("brain")?.row, assignment.nodes.length - 1);
  assert.ok(rows.indexOf("child") < rows.indexOf("late-dependency"), "a child is above its parent");
  assert.ok(rows.indexOf("late-dependency") < rows.indexOf("early"), "newer tasks sit above older ones");
});

test("Git Graph main session badge follows state.brain.state", () => {
  setLanguage("zh");
  assert.equal(brainGraphStatus("idle").label, "主脑 · 空闲");
  assert.equal(brainGraphStatus("idle", 2).label, "主脑 · 空闲（子任务运行中）");
  assert.equal(brainGraphStatus("working").label, "主脑 · 工作中");
  assert.equal(brainGraphStatus("warning").label, "主脑 · 预警");
  assert.equal(brainGraphStatus("error").label, "主脑 · 待处理");

  setLanguage("en");
  assert.equal(brainGraphStatus("idle").label, "Brain · Idle");
  assert.equal(brainGraphStatus("idle", 2).label, "Brain · Idle (subagents running)");
  assert.equal(brainGraphStatus("working").label, "Brain · Working");
  assert.equal(brainGraphStatus("warning").label, "Brain · Warning");
  assert.equal(brainGraphStatus("error").label, "Brain · Attention");
  setLanguage("auto");
});

/* ------------------------------------------------------------------ *
 * 7. Star Map dependency lineage
 * ------------------------------------------------------------------ */

test("Star Map keeps depends_on edges between primary and settled nodes", () => {
  const layout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [
      { id: "plan", tier: "active" },
      { id: "impl", tier: "active" },
    ],
    settled: [{ id: "explore", tier: "settled" }],
  });
  const edges = starDependencyEdges(
    [
      { id: "brain", dependsOn: [] },
      { id: "explore", dependsOn: [] },
      { id: "impl", dependsOn: ["plan", "explore"] },
    ],
    layout,
  );
  assert.deepEqual(edges, [
    { from: "plan", to: "impl", kind: "primary" },
    { from: "explore", to: "impl", kind: "lineage" },
  ]);
});
})();

(() => {
// Cockpit view: symmetric hover components,
// bottom-anchored settled zones, staggered branch
// lanes/colors, equal-track scorecard, failure diagnostics, settings mutation
// guards, and i18n parity.
/// <reference lib="dom" />



function failureNode(
  code:
    | "timed_out"
    | "idle_timeout"
    | "loop_guard"
    | "auth_required"
    | "network_error"
    | "failed"
    | "cancelled",
  duration: number | null = null,
  touched = false,
  detail: string | null = null,
) {
  return {
    failure_code: code,
    failure_duration_sec: duration,
    failure_touched_files: touched,
    failure_detail: detail,
  };
}

/* ------------------------------------------------------------------ *
 * 1. Symmetric connected-component hover highlight
 * ------------------------------------------------------------------ */

test("hover highlight is the same undirected connected component from either end", () => {
  const chain = [
    { id: "a", dependsOn: [] as string[] },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["b"] },
    { id: "d", dependsOn: ["c"] },
    { id: "isolated", dependsOn: [] as string[] },
    { id: "bridge", dependsOn: ["d", "tail"] },
    { id: "tail", dependsOn: ["bridge"] },
  ];
  const fromA = starConnectedComponent(chain, "a");
  const fromB = starConnectedComponent(chain, "b");
  const fromD = starConnectedComponent(chain, "d");
  assert.deepEqual([...fromA].sort(), ["a", "b", "c", "d", "bridge", "tail"].sort());
  assert.deepEqual([...fromB].sort(), [...fromA].sort());
  assert.deepEqual([...fromD].sort(), [...fromA].sort());
  assert.deepEqual([...starConnectedComponent(chain, "isolated")], ["isolated"]);
  assert.deepEqual([...starConnectedComponent(chain, "missing")], []);
});

/* ------------------------------------------------------------------ *
 * 2. Settled zone top-anchored flow (zero vertical jump on expand/collapse)
 * ------------------------------------------------------------------ */

test("settled zone flows directly below the stage with zero dead space and zero jump when expanding", () => {
  const settled3 = Array.from({ length: 3 }, (_, index) => ({
    id: `done-${index}`,
    tier: "settled" as const,
  }));
  const layout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [{ id: "run", tier: "active" }],
    settled: settled3,
  });
  const bottomWhitespace = layout.height - layout.margin - layout.settledBottom;
  assert.ok(
    bottomWhitespace >= 0 && bottomWhitespace < 1,
    `settled zone must fit content tightly without dead space, got ${bottomWhitespace}px`,
  );
  assert.equal(layout.settledHeaderY, layout.primaryBottom + 15);
  assert.equal(layout.settledTop, layout.settledHeaderY + STAR_SETTLED_STRIP_HEIGHT);
  assert.equal(layout.safe.bottom, layout.height - STAR_MARGIN);
  assert.equal(layout.nodes.filter((node) => node.tier === "settled").length, 3);

  // Expanding/collapsing settled gems must never shift Brain, active orbs,
  // SETTLED header, or leading gems in either idle+settled or active+settled states.
  for (const active of [[], [{ id: "run", tier: "active" as const }]]) {
    const collapsed = computeStarMapLayout({
      width: 440,
      brain: { id: "brain", tier: "brain" },
      active,
      settled: Array.from({ length: 23 }, (_, index) => ({
        id: `g-${index}`,
        tier: "settled" as const,
      })),
      settledTrailingSlot: true,
    });
    const expanded = computeStarMapLayout({
      width: 440,
      brain: { id: "brain", tier: "brain" },
      active,
      settled: Array.from({ length: 60 }, (_, index) => ({
        id: `g-${index}`,
        tier: "settled" as const,
      })),
      settledTrailingSlot: true,
    });
    assert.equal(collapsed.settledHeaderY, expanded.settledHeaderY);
    assert.equal(collapsed.settledTop, expanded.settledTop);
    assert.ok(expanded.height > collapsed.height, "expanding grows canvas downward");
    assert.equal(
      collapsed.nodes.find((n) => n.id === "brain")?.y,
      expanded.nodes.find((n) => n.id === "brain")?.y,
    );
    if (active.length > 0) {
      assert.equal(
        collapsed.nodes.find((n) => n.id === "run")?.y,
        expanded.nodes.find((n) => n.id === "run")?.y,
      );
    }
    for (let i = 0; i < 23; i += 1) {
      assert.equal(
        collapsed.nodes.find((n) => n.id === `g-${i}`)?.y,
        expanded.nodes.find((n) => n.id === `g-${i}`)?.y,
      );
    }
    assert.ok(expanded.height - expanded.margin - expanded.settledBottom < 1);
  }
});

/* ------------------------------------------------------------------ *
 * 4. Staggered branch lanes + distinct lineage colors
 * ------------------------------------------------------------------ */

function node(id: string, start: number, end: number | null, deps: string[] = []): CockpitNode {
  const active = end === null;
  return {
    id,
    title: id,
    subtitle: "",
    vendor: "dsh",
    provider: "deepseek",
    model: "",
    orbState: active ? "executing" : "completed",
    tone: active ? "run" : "pass",
    pill: "",
    col: 1,
    row: 0,
    jobId: id,
    status: active ? "running" : "completed",
    diffStat: "",
    elapsedSec: end === null ? 0 : end - start,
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
    dependsOn: deps,
    createdAt: start,
    startedAt: start,
    finishedAt: end,
    endedAt: end,
    batchId: "b",
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
  };
}

test("consecutive independent roots use staggered lanes and distinct colors", () => {
  const brain = { ...node("brain", 0, null), status: "idle", tone: "queued" as const, orbState: "queued" as const };
  const roots = [node("a", 0, 10), node("b", 12, 22), node("c", 24, 34)];
  const child = node("a-child", 10, 20, ["a"]);
  const assignment = assignGraphLanes([brain, ...roots, child], []);
  const lanes = roots.map((root) => assignment.byId.get(root.id)?.lane);
  assert.deepEqual(lanes, [1, 2, 3]);
  const colors = roots.map((root) => assignment.byId.get(root.id)?.colorIndex);
  assert.deepEqual(colors, [0, 1, 2]);
  assert.equal(new Set(colors.map((index) => branchColor(index ?? 0))).size, 3);
  assert.equal(assignment.byId.get("a-child")?.lane, lanes[0]);
  assert.equal(assignment.byId.get("a-child")?.colorIndex, colors[0]);
  assert.equal(GRAPH_BRANCH_COLORS.length, 6);
  assert.equal(branchColor(6), branchColor(0));
  assert.equal(GRAPH_INDEPENDENT_LANES, 4);
  assert.ok(assignment.laneCount <= 5, "track stays compact for a 440px side panel");
});

/* ------------------------------------------------------------------ *
 * 4b. 440px Git Graph track width + SVG height sync
 * ------------------------------------------------------------------ */

test("440px graph tracks fit panel width and SVG height follows accordions", () => {
  for (const lanes of [1, 2, 3, 4, 5]) {
    assert.ok(
      graphTrackWidth(lanes) <= 440,
      `track width for ${lanes} lanes must fit the 440px panel`,
    );
  }

  const collapsed = [
    { id: "a", top: 0, height: 36 },
    { id: "b", top: 36, height: 36 },
  ];
  const rowExpanded = [
    { id: "a", top: 0, height: 170 },
    { id: "b", top: 170, height: 36 },
  ];
  const filesExpanded = [
    { id: "a", top: 0, height: 260 },
    { id: "b", top: 260, height: 36 },
  ];
  assert.equal(graphSvgHeight(collapsed), 72);
  assert.equal(graphSvgHeight(rowExpanded), 206);
  assert.equal(graphSvgHeight(filesExpanded), 296);
  assert.ok(graphSvgHeight(collapsed) < graphSvgHeight(rowExpanded));
  assert.ok(graphSvgHeight(rowExpanded) < graphSvgHeight(filesExpanded));
});

/* ------------------------------------------------------------------ *
 * 5. Equal-track scorecard + subagent terminology
 * ------------------------------------------------------------------ */

test("both scorecard rows use full-width equal tracks and subagent wording", () => {
  setLanguage("zh");
  const comparison = {
    main: {
      totalTokens: 900,
      cachedTokens: 300,
      uncachedInputTokens: 500,
      outputTokens: 100,
      cacheHitRate: 33,
      calls: 5,
      hasData: true,
    },
    subagents: {
      totalTokens: 450,
      cachedTokens: 90,
      uncachedInputTokens: 320,
      outputTokens: 40,
      cacheHitRate: 22,
      jobCount: 2,
      toolCalls: 7,
      hasData: true,
    },
  };
  const markup = renderScorecardHtml(comparison);
  assert.equal((markup.match(/class="gi-dual-track"/g) ?? []).length, 2);
  assert.equal((markup.match(/class="gi-dual-head"/g) ?? []).length, 2);
  assert.match(markup, /5 轮对话 · 派发 2 次子代理/);
  assert.match(markup, /2 个子代理 · 7 次工具/);
  assert.doesNotMatch(markup, /jobs|任务 ·/);
  assert.match(markup, /width:\s*50\.000%/);
  assert.equal(formatBrainMeta({ calls: 2 }, { jobCount: 0 }), "2 轮对话 · 未派发子代理");
  assert.equal(formatSubagentMeta({ jobCount: 1, toolCalls: 2 }), "1 个子代理 · 2 次工具");
  assert.equal(formatSubagentMeta({ jobCount: 0, toolCalls: 0 }), "0 个子代理 · 0 次工具");

  setLanguage("en");
  assert.equal(formatBrainMeta({ calls: 2 }, { jobCount: 0 }), "2 turns · no subagents");
  assert.equal(formatSubagentMeta({ jobCount: 1, toolCalls: 2 }), "1 subagent · 2 tools");
  assert.equal(formatSubagentMeta({ jobCount: 2, toolCalls: 1 }), "2 subagents · 1 tool");
  assert.equal(formatBrainMeta({ calls: 1 }, { jobCount: 1 }), "1 turn · 1 subagent");
  assert.match(renderScorecardHtml(comparison), /5 turns · 2 subagents/);
  setLanguage("auto");
});

/* ------------------------------------------------------------------ *
 * 6. Context bucket i18n + full dictionary parity
 * ------------------------------------------------------------------ */

test("context buckets translate from stable keys in ZH and EN with full parity", () => {
  assert.deepEqual(Object.keys(ZH).sort(), Object.keys(EN).sort());
  const keys = [
    "messages",
    "system_prompt",
    "system_tools",
    "mcp_tools",
    "skills",
    "rules_memory",
    "memory_files",
    "host_context",
  ];
  setLanguage("zh");
  assert.equal(contextBucketLabel({ key: "messages", label: "fallback" }), "对话消息");
  assert.equal(contextBucketLabel({ key: "system_prompt", label: "fallback" }), "系统提示");
  assert.equal(contextBucketLabel({ key: "memory_files", label: "fallback" }), "记忆文件");
  for (const key of keys) {
    const translated = contextBucketLabel({ key, label: "RAW" });
    assert.notEqual(translated, "RAW", `ZH bucket ${key} must translate`);
    assert.notEqual(translated, `context.bucket.${key}`);
  }
  assert.equal(contextBucketLabel({ key: "future_bucket", label: "Future" }), "Future");

  setLanguage("en");
  assert.equal(contextBucketLabel({ key: "messages", label: "fallback" }), "Messages");
  assert.equal(contextBucketLabel({ key: "system_tools", label: "fallback" }), "Built-in tools");
  assert.equal(contextBucketLabel({ key: "host_context", label: "fallback" }), "Host context");
  for (const key of keys) {
    const translated = contextBucketLabel({ key, label: "RAW" });
    assert.notEqual(translated, "RAW", `EN bucket ${key} must translate`);
  }
  setLanguage("auto");
});

/* ------------------------------------------------------------------ *
 * 7. Settings save/guard + forced-refresh concurrency
 * ------------------------------------------------------------------ */

test("forced fetch never hangs when a poll is already in flight", async () => {
  let current: number | null = 0;
  let request = 0;
  let release: () => void = () => undefined;
  const firstGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const coordinator = createFetchCoordinator<number>({
    current: () => current,
    run: async () => {
      request += 1;
      if (request === 1) {
        await firstGate;
        current = 1;
        return 1;
      }
      current = request;
      return request;
    },
  });
  const poll = coordinator.fetch();
  await Promise.resolve();
  const forcedA = coordinator.fetch({ force: true });
  const forcedB = coordinator.fetch({ force: true });
  assert.equal(coordinator.isPolling(), true);
  release();
  const results = await Promise.race([
    Promise.all([poll, forcedA, forcedB]),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("forced fetch hung")), 500)),
  ]);
  assert.equal(results[0], 1);
  assert.equal(results[1], 2);
  assert.equal(results[2], 2);
  assert.equal(request, 2);
  assert.equal(coordinator.isPolling(), false);
  assert.equal(coordinator.pendingCount(), 0);
});

test("forced fetch settles every caller when follow-up and onFresh throw", async () => {
  let request = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const coordinator = createFetchCoordinator<number>({
    current: () => 0,
    run: async () => {
      request += 1;
      if (request === 1) {
        await gate;
        return 1;
      }
      throw new Error("follow-up request failed");
    },
    onFresh: () => {
      throw new Error("onFresh repaint failed");
    },
  });
  const poll = coordinator.fetch();
  await Promise.resolve();
  const forced = coordinator.fetch({ force: true });
  release();
  const results = await Promise.race([
    Promise.all([poll, forced]),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("queued fetch was stranded")), 500),
    ),
  ]);
  assert.equal(results[0], 1);
  assert.equal(results[1], 0);
  assert.equal(request, 2);
  assert.equal(coordinator.isPolling(), false);
  assert.equal(coordinator.pendingCount(), 0);
});

test("createFetchCoordinator aborts superseded in-flight signal on forced refresh and abort()", async () => {
  const signals: AbortSignal[] = [];
  let request = 0;
  const coordinator = createFetchCoordinator<number>({
    current: () => 0,
    run: async (context) => {
      request += 1;
      signals.push(context.signal);
      if (request === 1) {
        return new Promise<number>((_resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      return 2;
    },
  });
  const first = coordinator.fetch();
  await Promise.resolve();
  assert.equal(signals[0]?.aborted, false);
  const forced = coordinator.fetch({ force: true });
  assert.equal(signals[0]?.aborted, true, "forced refresh aborts superseded in-flight request");
  const results = await Promise.all([first, forced]);
  assert.deepEqual(results, [0, 2]);
  assert.equal(request, 2);

  // Explicit abort() cancels an in-flight read without starting a follow-up.
  const hangCoordinator = createFetchCoordinator<number>({
    current: () => 5,
    run: (context) =>
      new Promise<number>((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      }),
  });
  const pending = hangCoordinator.fetch({ force: true });
  await Promise.resolve();
  hangCoordinator.abort();
  assert.equal(await pending, 5);
  assert.equal(hangCoordinator.isPolling(), false);
});

test("settings guard blocks stale poll rollbacks during save and the hold window", () => {
  const base: CockpitUiSettings = {
    delegationGranularity: "balanced",
    defaultExecutor: "dsh",
    disabledExecutors: [],
    strictDelegate: true,
    pollGuardEnabled: true,
    contextWarnPct: 60,
    contextCriticalPct: 80,
    ttlWarningEnabled: true,
    ttlWarningMinutes: 5,
    language: "auto",
    theme: "auto",
    sidebarTitleStatus: true,
    dshReasoningEffort: "inherit",
    dshExplorerReasoningEffort: "inherit",
    autoOpenPanel: true,
    envOverrides: {},
  };
  const now = Date.now();
  const optimistic = new Map([
    ["delegationGranularity", { value: "fine", at: now }],
    ["language", { value: "en", at: now }],
  ] as const);
  const during = guardSettingsSnapshot(base, optimistic, now + 10);
  assert.equal(during.delegationGranularity, "fine");
  assert.equal(during.language, "en");
  const inFlight = guardSettingsSnapshot(base, optimistic, now + SETTINGS_OPTIMISTIC_HOLD_MS + 1, SETTINGS_OPTIMISTIC_HOLD_MS, true);
  assert.equal(inFlight.delegationGranularity, "fine", "an in-flight save holds even past the normal window");
  const expired = guardSettingsSnapshot(base, optimistic, now + SETTINGS_OPTIMISTIC_HOLD_MS + 1);
  assert.equal(expired.delegationGranularity, "balanced", "once the hold expires the server state wins");
});


/* ------------------------------------------------------------------ *
 * 8. Settings env locks, rollback, ordering, thresholds, 512k first paint
 * ------------------------------------------------------------------ */

function settingsHost(): HTMLElement {
  return {
    hidden: false,
    innerHTML: "",
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
}

test("env-overridden settings controls lock with a bilingual hint", () => {
  const state = normalizeCockpitState({
    settings: {
      session_activation_mode: "always_on",
      default_executor: "codex",
      env_overrides: {
        session_activation_mode: "BRAWN_SESSION_ACTIVATION_MODE",
        default_executor: "BRAWN_DEFAULT_EXECUTOR",
      },
    },
    executors: [
      { name: "dsh", available: true },
      { name: "claude", available: true },
      { name: "codex", available: true },
    ],
  });
  assert.deepEqual(state.settings.envOverrides, {
    sessionActivationMode: "BRAWN_SESSION_ACTIVATION_MODE",
    defaultExecutor: "BRAWN_DEFAULT_EXECUTOR",
  });

  setLanguage("zh");
  const zh = renderSettingsHtml(state);
  assert.doesNotMatch(zh, /data-gran-opt/);
  assert.match(zh, /由环境变量 BRAWN_SESSION_ACTIVATION_MODE 锁定/);
  assert.match(zh, /由环境变量 BRAWN_DEFAULT_EXECUTOR 锁定/);
  assert.match(zh, /data-executor="claude"[^>]*disabled/);

  setLanguage("en");
  const en = renderSettingsHtml(state);
  assert.match(en, /Locked by env BRAWN_SESSION_ACTIVATION_MODE/);
  assert.match(en, /Locked by env BRAWN_DEFAULT_EXECUTOR/);
  setLanguage("auto");
});


test("failed mutations roll back optimistic fields and language", async () => {
  const { window, host, cleanup } = createHappyDom();
  const base = emptyState();
  const state: CockpitState = {
    ...base,
    settings: { ...base.settings, language: "zh" },
  };
  setLanguage("zh");
  try {
    render(
      h(SettingsView, {
        state,
        updateSettings: async () => {
          throw new Error("backend unavailable");
        },
      }),
      host,
    );

    const click = async (selector: string) => {
      const el = host.querySelector<HTMLElement>(selector);
      assert.ok(el, `missing ${selector}`);
      el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
      await flush();
    };

    await click('button[data-session-activation-mode="always_on"]');
    assert.equal(
      host.querySelector('button[data-session-activation-mode="opt_in"]')?.getAttribute("aria-checked"),
      "true",
    );

    await click('button[data-setting="sidebar-title"]');
    assert.equal(
      host.querySelector('button[data-setting="sidebar-title"]')?.getAttribute("aria-checked"),
      "true",
    );

    await click('button[data-language="en"]');
    assert.equal(
      host.querySelector('button[data-language="zh"]')?.getAttribute("aria-checked"),
      "true",
    );
    assert.equal(getLanguage(), "zh");
  } finally {
    render(null, host);
    setLanguage("auto");
    await cleanup();
  }
});

test("out-of-order save responses cannot overwrite a newer mutation", async () => {
  const { window, host, cleanup } = createHappyDom();
  const pending = new Map<string, (value: { settings: Partial<CockpitUiSettings> }) => void>();
  const base = emptyState();
  const state: CockpitState = {
    ...base,
    executors: [
      { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", isDefault: true },
      { name: "claude", available: true, path: "/bin/claude", version: "1.0", isDefault: false },
      { name: "codex", available: true, path: "/bin/codex", version: "1.0", isDefault: false },
    ],
  };
  try {
    render(
      h(SettingsView, {
        state,
        updateSettings: (patch) =>
          new Promise((resolve) => {
            pending.set(String(patch.default_executor), resolve);
          }),
      }),
      host,
    );

    host
      .querySelector<HTMLElement>('button[data-executor="claude"]')!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush(2);
    host
      .querySelector<HTMLElement>('button[data-executor="codex"]')!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush(2);

    pending.get("codex")?.({ settings: { defaultExecutor: "codex" } });
    await flush();
    pending.get("claude")?.({ settings: { defaultExecutor: "claude" } });
    await flush();

    assert.ok(host.querySelector('[data-executor-active="codex"]'));
  } finally {
    render(null, host);
    await cleanup();
  }
});

test("frontend threshold clamp matches the backend 5% gap", () => {
  assert.deepEqual(clampContextThresholds(90, 80), { warn: 90, critical: 95 });
  assert.deepEqual(clampContextThresholds(60, 61), { warn: 60, critical: 65 });
  assert.deepEqual(clampContextThresholds(20, 99), { warn: 30, critical: 98 });
  assert.deepEqual(clampContextThresholds(80, 82), { warn: 80, critical: 85 });

  setLanguage("zh");
  assert.match(t("settings.context.hint"), /至少高于预警阈值 5%/);
  setLanguage("en");
  assert.match(t("settings.context.hint"), /at least 5% above warning/);
  setLanguage("auto");
});

test("first paint and partial payloads default to the 512k context window", () => {
  const paint = emptyState();
  assert.equal(paint.context.windowLimit, 512_000);
  assert.equal(paint.scorecard.brainContextLimit, 512_000);

  const partial = normalizeCockpitState({});
  assert.equal(partial.context.windowLimit, 512_000);
  assert.equal(partial.scorecard.brainContextLimit, 512_000);

  const partialContext = normalizeCockpitState({
    context: { total_used_tokens: 12_000 },
  });
  assert.equal(partialContext.context.windowLimit, 512_000);
  assert.equal(partialContext.scorecard.brainContextLimit, 512_000);
});

/* ------------------------------------------------------------------ *
 * 9. Failure diagnostics
 * ------------------------------------------------------------------ */

test("failure banners render clear bilingual diagnostics for timeout/failed/loop", () => {
  setLanguage("zh");
  assert.equal(failureReasonText(failureNode("timed_out", 300, true)), "超时（5 分钟 · 已改代码）");
  assert.equal(failureReasonText(failureNode("timed_out", 600, false)), "超时（10 分钟 · 未改代码）");
  const zhTimeout = failureBannerMarkup(failureNode("timed_out", 600, false), "popover");
  assert.match(zhTimeout, /data-failure-code="timed_out"/);
  assert.match(zhTimeout, /可让主脑继续处理/);
  assert.doesNotMatch(zhTimeout, /点击下方展开详情/);
  assert.equal(failureReasonText(failureNode("loop_guard", 90, true)), "触发循环保护，已暂停（已改代码）");
  assert.match(failureReasonText(failureNode("failed", 120, false, "AssertionError: boom")), /执行失败/);
  assert.match(failureBannerMarkup(failureNode("failed", 120, false, "AssertionError: boom"), "graph"), /AssertionError: boom/);

  setLanguage("en");
  assert.equal(
    failureReasonText(failureNode("timed_out", 600, false)),
    "Timed out (10m · no code changed)",
  );
  assert.equal(
    failureReasonText(failureNode("idle_timeout", 300, true)),
    "Idle timeout (5m · code changed)",
  );
  assert.match(failureReasonText(failureNode("loop_guard")), /Loop guard tripped; paused/);
  const enGraph = failureBannerMarkup(failureNode("failed", 60, false), "graph");
  assert.match(enGraph, /Execution failed/);
  assert.match(enGraph, /Ask Brain to retry, or mark it resolved below/);

  // auth_required: dedicated bilingual diagnostics + login/retry hints.
  setLanguage("zh");
  const zhAuth = failureReasonText(failureNode("auth_required", 10, false));
  assert.match(zhAuth, /执行器未登录或登录已过期/);
  assert.doesNotMatch(zhAuth, /执行失败/);
  const zhAuthBanner = failureBannerMarkup(failureNode("auth_required", 10, false), "graph");
  assert.match(zhAuthBanner, /data-failure-code="auth_required"/);
  assert.match(zhAuthBanner, /登录对应 Agent 后即可重试/);
  assert.doesNotMatch(zhAuthBanner, /可让主脑继续处理/);
  assert.match(
    failureReasonText(failureNode("network_error", 10, false)),
    /网络波动导致执行中断/,
  );
  const zhNetBanner = failureBannerMarkup(failureNode("network_error", 10, false), "popover");
  assert.match(zhNetBanner, /data-failure-code="network_error"/);
  assert.match(zhNetBanner, /可直接重试/);

  setLanguage("en");
  const enAuth = failureReasonText(failureNode("auth_required", 10, false));
  assert.match(enAuth, /Executor is signed out or its login expired/i);
  assert.doesNotMatch(enAuth, /Execution failed/);
  const enAuthGraph = failureBannerMarkup(failureNode("auth_required", 10, false), "graph");
  assert.match(enAuthGraph, /Sign in to the agent and retry/);
  assert.doesNotMatch(enAuthGraph, /Ask Brain to retry/);
  assert.match(
    failureReasonText(failureNode("network_error", 10, false)),
    /Network hiccup interrupted execution/i,
  );
  const enNetPopover = failureBannerMarkup(failureNode("network_error", 10, false), "popover");
  assert.match(enNetPopover, /retry directly/i);
  setLanguage("auto");
});

test("CockpitView wires AttentionBanner auth/network CTAs and Settings Agents sign-in to adapter actions", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 180 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    const authNode = {
      id: "job-auth-9",
      title: "Fix billing auth",
      subtitle: "Antigravity CLI",
      vendor: "agy" as const,
      provider: "google" as const,
      model: "",
      orbState: "failed" as const,
      tone: "fail" as const,
      pill: "Failed",
      col: 1 as const,
      row: 0,
      jobId: "job-auth-9",
      status: "failed",
      diffStat: "",
      elapsedSec: 8,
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
      createdAt: null,
      startedAt: null,
      endedAt: 1_700_000_300,
      batchId: "",
      finishedAt: null,
      failure_code: "auth_required" as const,
      failure_duration_sec: null,
      failure_touched_files: false,
      failure_detail: "not logged in",
      dependsOn: [],
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "job-auth-9",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    };
    const state = {
      ...normalizeCockpitState({
        priority_state: "done",
        session: { conversation_id: "conv-auth", scoped: true, unbound: false },
        executors: [
          { name: "dsh", available: true, version: "1.0.0", is_default: true },
          {
            name: "agy",
            available: true,
            version: "2.1.0",
            is_default: false,
            readiness: "needs_setup",
            readiness_reason: "auth_expired",
          },
        ],
      }),
      nodes: [authNode],
    };
    const loginCalls: string[] = [];
    const retryCalls: string[] = [];
    const probeCalls: number[] = [];
    const adapter = {
      fetchState: async () => state,
      openExecutorLogin: async (executor: string) => {
        loginCalls.push(executor);
        return {
          ok: true,
          launched: true,
          mode: "open",
          executor,
          command: "agy login",
          launch_target: "terminal",
        };
      },
      retryTask: async (jobId: string) => {
        retryCalls.push(jobId);
        return { ok: true, jobId: "job-new", retriedFrom: jobId };
      },
      probeExecutors: async () => {
        probeCalls.push(Date.now());
        return state.executors;
      },
    } as unknown as CockpitAdapter;

    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    render(
      h(CockpitView, {
        mode: "drawer",
        adapter,
        state,
        manualPolling: true,
        settingsOpen: true,
        notify: () => undefined,
      }),
      root,
    );
    // Header renders the banner with one-click Sign in + Retry.
    assert.ok(root.querySelector('[data-attention-act="sign-in"]'));
    assert.ok(root.querySelector('[data-attention-act="retry"]'));
    assert.equal(root.querySelector('[data-attention-act="ask-brain"]'), null);
    assert.equal(root.querySelector('[data-attention-act="locate"]'), null);

    // Settings -> Agents shows the auth_expired badge and sign-in button wired to the adapter.
    const settingsSignIn = root.querySelector<HTMLButtonElement>(
      '[data-executor-login="agy"]',
    );
    assert.ok(settingsSignIn, "Settings Agents sign-in button rendered");
    settingsSignIn.click();
    await flush(4);
    assert.deepEqual(loginCalls, ["agy"]);

    root.querySelector<HTMLButtonElement>('[data-attention-act="retry"]')!.click();
    await flush(4);
    assert.deepEqual(retryCalls, ["job-auth-9"]);
  } finally {
    setLanguage("auto");
    await dom.restore();
  }
});

test("resolved failures render a calm linked pill and lose the alarm styling", () => {
  const node = {
    ...failureNode("failed", 120, false, "AssertionError: boom"),
    attention: {
      active: false,
      code: "failed" as const,
      sourceJobId: "old-failed",
      resolved: true,
      resolvedBy: "resumed" as const,
      resolvedByJobId: "child-task",
      resolvedAt: 1_700_000_000,
    },
  };
  const note = resolutionNoteMarkup(node);
  assert.match(note, /gi-resolution-pill/);
  assert.match(note, /已续跑|Resumed/);
  assert.match(note, /data-graph-reveal="child-task"/);
  assert.match(note, /AssertionError: boom/);
  assert.doesNotMatch(note, /gi-failure-banner/);

  const superseded = resolutionNoteMarkup({
    ...node,
    attention: { ...node.attention, resolvedBy: "superseded" },
  });
  assert.match(superseded, /已接替|Superseded/);
  const dismissed = resolutionNoteMarkup({
    ...node,
    attention: { ...node.attention, resolvedBy: "dismissed", resolvedByJobId: "" },
  });
  assert.match(dismissed, /已归档|Archived/);
  assert.doesNotMatch(dismissed, /data-graph-reveal/);
});

test("SettingsView renders amber setup-needed badge and ZH/EN hints for dsh readiness", () => {
  const makeState = (reason: "desktop_account_only" | "missing_api_key") =>
    normalizeCockpitState({
      priority_state: "idle",
      executors: [
        {
          name: "dsh",
          available: true,
          version: "0.2.2",
          is_default: true,
          readiness: "needs_setup",
          readiness_reason: reason,
        },
        {
          name: "claude",
          available: true,
          version: "1.0.0",
          is_default: false,
        },
      ],
    });

  try {
    setLanguage("zh");
    const zhDesktop = renderSettingsHtml(makeState("desktop_account_only"));
    assert.match(zhDesktop, /gi-badge is-warn">需配置 API Key</);
    assert.match(zhDesktop, /DeepSeek 网页账号仅限桌面端使用；请在 DeepSeek Harness → Models 中配置 API Key（或配置 headless profile）后点击重新检测。/);
    const zhMissing = renderSettingsHtml(makeState("missing_api_key"));
    assert.match(zhMissing, /data-readiness-reason="missing_api_key"/);
    assert.match(zhMissing, /DEEPSEEK_API_KEY/);

    setLanguage("en");
    const enDesktop = renderSettingsHtml(makeState("desktop_account_only"));
    assert.match(enDesktop, /gi-badge is-warn">Setup needed</);
    assert.match(enDesktop, /DeepSeek web account login only works in the desktop app; add an API key in DeepSeek Harness → Models \(or configure the headless profile\), then click Re-check\./);
    const enMissing = renderSettingsHtml(makeState("missing_api_key"));
    assert.match(enMissing, /data-readiness-reason="missing_api_key"/);
    assert.match(enMissing, /DEEPSEEK_API_KEY/);
  } finally {
    setLanguage("auto");
  }
});

test("native-open maps launch_target names cleanly and hides dsh buttons when tui profile is absent", () => {
  assert.equal(formatNativeLaunchTarget("deepseek_harness_app"), "DeepSeek Harness");
  assert.equal(formatNativeLaunchTarget("terminal"), "Terminal");
  assert.equal(formatNativeLaunchTarget("iterm2"), "iTerm2");
  assert.equal(formatNativeLaunchTarget("custom-app"), "custom-app");

  const dom = installHappyDomGlobals();
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const makePayload = (dshTuiAvailable: boolean) =>
      normalizeCockpitState({
        priority_state: "done",
        capabilities: {
          dsh: true,
          claude: true,
          codex: true,
          agy: true,
          agentapi: true,
          dsh_tui_available: dshTuiAvailable,
        },
        executors: [
          { name: "dsh", available: true, is_default: true, native_open_supported: dshTuiAvailable },
          { name: "claude", available: true, is_default: false, native_open_supported: true },
        ],
        topology: {
          batch_id: "b1",
          nodes: [
            { id: "brain", kind: "brain", title: "AGY", status: "idle", executor: "agy" },
            {
              id: "dsh-job",
              job_id: "dsh-job",
              kind: "worker",
              title: "DSH task",
              status: "completed",
              orb_state: "completed",
              executor: "dsh",
              session_id: "dsh-sess-1",
            },
            {
              id: "claude-job",
              job_id: "claude-job",
              kind: "worker",
              title: "Claude task",
              status: "completed",
              orb_state: "completed",
              executor: "claude",
              session_id: "claude-sess-1",
            },
          ],
          edges: [
            { from: "brain", to: "dsh-job", state: "completed" },
            { from: "brain", to: "claude-job", state: "completed" },
          ],
        },
      });

    // Without dsh tui profile: dsh hides open/copy buttons; claude keeps them.
    render(h(GitGraphView, { state: makePayload(false) }), root);
    const dshRowNoTui = root.querySelector('[data-graph-row="dsh-job"]')!;
    const claudeRowNoTui = root.querySelector('[data-graph-row="claude-job"]')!;
    assert.equal(dshRowNoTui.querySelector("[data-graph-open-native]"), null);
    assert.equal(dshRowNoTui.querySelector("[data-graph-copy-command]"), null);
    assert.ok(claudeRowNoTui.querySelector("[data-graph-open-native]"));
    assert.ok(claudeRowNoTui.querySelector("[data-graph-copy-command]"));

    // With dsh tui profile: dsh shows open/copy buttons too.
    render(h(GitGraphView, { state: makePayload(true) }), root);
    const dshRowWithTui = root.querySelector('[data-graph-row="dsh-job"]')!;
    assert.ok(dshRowWithTui.querySelector("[data-graph-open-native]"));
    assert.ok(dshRowWithTui.querySelector("[data-graph-copy-command]"));
    render(null, root);
  } finally {
    dom.restore();
  }
});
})();
