import { describe, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { installMiniDom } from "../../tests/helpers/miniDom";
import { normalizeCockpitState } from "./cockpit/cockpitContract";
import { renderDualBarScorecard } from "./cockpit/scorecard";
import {
  renderSettingsMarkup,
  SETTINGS_GROUP_KEYS,
  SETTINGS_SECTION_KEYS,
  SettingsView,
} from "./cockpit/settingsView";
import { computeStarMapLayout } from "./cockpit/topoLayout";
import { pendingCapsuleMarkup } from "./cockpit/miniTopo";
import { GitGraphView } from "./cockpit/gitGraphView";
import { setLanguage } from "./i18n";
import { TrajectoryView } from "./debug/trajectoryView";
import { StatsView } from "./debug/statsView";

async function loadFixture(scenario = "complex_swarm") {
  const mod = await import(pathToFileURL(path.resolve("ui/dev/fixtures.mjs")).href);
  const respond = mod.createFixtureResponder();
  const res = respond(scenario, "side_panel", "app_job_action", {
    action: "get_cockpit_state",
  });
  return normalizeCockpitState(res.structuredContent);
}

describe("Refactor UI Boundary: Built Bundle & Rendered DOM Contracts", () => {
  test("built dist/ui/side-panel.html is self-contained and within the 1 MiB budget", () => {
    const bundlePath = path.resolve("dist/ui/side-panel.html");
    const html = fs.readFileSync(bundlePath, "utf8");
    const bytes = Buffer.byteLength(html, "utf8");
    assert.ok(bytes > 50_000, "side-panel bundle must not be empty");
    assert.ok(bytes < 1024 * 1024, `side-panel bundle (${bytes} B) exceeded 1 MiB soft budget`);
    assert.match(html, /<script src="\/preload\.js"><\/script>/);
    assert.match(html, /<style>[\s\S]+<\/style>/);
    assert.match(html, /<div id="app" class="app"><\/div>/);
    assert.equal(html.includes("https://cdn."), false);
  });

  test("Cockpit Scorecard, Star Map layout, Pending Capsule, and Git Graph render cleanly", async () => {
    const env = installMiniDom();
    const win = globalThis.window as unknown as {
      requestAnimationFrame?: (cb: (ts: number) => void) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    win.requestAnimationFrame = () => 1;
    win.cancelAnimationFrame = () => undefined;
    try {
      setLanguage("en");
      const state = await loadFixture("complex_swarm");

      const scorecardHtml = renderDualBarScorecard(state.scorecard.comparison);
      assert.match(scorecardHtml, /data-score-row="brain"/);
      assert.match(scorecardHtml, /data-score-row="subagents"/);

      const layout = computeStarMapLayout({
        width: 360,
        brain: { id: "brain", tier: "brain" },
        active: state.nodes.map((node) => ({ id: node.id, tier: "active" as const })),
      });
      assert.ok(layout.height > 0);
      assert.ok(layout.nodes.length >= 1);

      const capsuleHtml = pendingCapsuleMarkup(state.pendingCompletions);
      assert.equal(typeof capsuleHtml, "string");

      const graphHost = env.document.createElement("div") as unknown as HTMLElement;
      const graph = new GitGraphView(graphHost, {});
      graph.update(state);
      assert.ok(graphHost.innerHTML.length > 100, "Git Graph should render markup");
    } finally {
      setLanguage("auto");
      env.restore();
    }
  });

  test("Settings slide-over renders all 4 groups and 12 sections across zh and en", async () => {
    const env = installMiniDom();
    const win = globalThis.window as unknown as {
      requestAnimationFrame?: (cb: (ts: number) => void) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    win.requestAnimationFrame = () => 1;
    win.cancelAnimationFrame = () => undefined;
    try {
      const state = await loadFixture("complex_swarm");
      assert.deepEqual(
        [...SETTINGS_GROUP_KEYS],
        ["orchestration", "automation", "context", "interface"],
      );
      assert.equal(SETTINGS_SECTION_KEYS.length, 12);

      for (const lang of ["zh", "en"] as const) {
        setLanguage(lang);
        const html = renderSettingsMarkup(state, lang);
        assert.ok(html.length > 1000, `Settings markup for ${lang} must be non-trivial`);
        assert.match(html, /data-settings-group="orchestration"/);
        assert.match(html, /data-settings-group="interface"/);
      }

      const host = env.document.createElement("div") as unknown as HTMLElement;
      const view = new SettingsView(host, {
        updateSettings: async () => undefined,
      });
      view.show(state);
      assert.ok(host.innerHTML.length > 500, "SettingsView.show must render slide-over DOM");
      view.dispose();
    } finally {
      setLanguage("auto");
      env.restore();
    }
  });

  test("DualBarScorecard and scorecardMath stay strictly acyclic", () => {
    const dualBarSource = fs.readFileSync(
      path.resolve("ui/src/components/DualBarScorecard.tsx"),
      "utf8",
    );
    const scorecardMathSource = fs.readFileSync(
      path.resolve("ui/src/cockpit/scorecardMath.ts"),
      "utf8",
    );
    assert.doesNotMatch(
      dualBarSource,
      /from\s+["'][^"']*\/scorecard(?:\.ts)?["']/,
      "DualBarScorecard.tsx must not import scorecard.ts",
    );
    assert.match(dualBarSource, /from\s+["']\.\.\/cockpit\/scorecardMath["']/);
    assert.doesNotMatch(
      scorecardMathSource,
      /from\s+["'][^"']*components/,
      "scorecardMath.ts must remain a leaf module with zero component imports",
    );

    const settingsComponentsDir = path.resolve("ui/src/components/settings");
    for (const entry of fs.readdirSync(settingsComponentsDir).filter((f) => f.endsWith(".tsx"))) {
      const source = fs.readFileSync(path.join(settingsComponentsDir, entry), "utf8");
      assert.doesNotMatch(
        source,
        /from\s+["'][^"']*cockpit\/(?:settings(?:\/|$)|settingsView)/,
        `${entry} must not import ui/src/cockpit/settings/* or settingsView`,
      );
    }
  });

  test("Debug views (TrajectoryView and StatsView) mount cleanly", () => {
    const env = installMiniDom();
    const doc = env.document as unknown as {
      addEventListener: () => void;
      removeEventListener: () => void;
    };
    doc.addEventListener = () => undefined;
    doc.removeEventListener = () => undefined;
    try {
      const trajHost = env.document.createElement("div") as unknown as HTMLElement;
      const trajView = new TrajectoryView(trajHost, { source: null, projectRoot: null });
      assert.ok(trajView);
      trajView.dispose();

      const statsHost = env.document.createElement("div") as unknown as HTMLElement;
      const statsView = new StatsView(statsHost, { source: null, projectRoot: null });
      assert.ok(statsView);
      statsView.dispose();
    } finally {
      env.restore();
    }
  });
});
