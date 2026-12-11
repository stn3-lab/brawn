import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { JobManager } from "../../src/jobs/jobs";
import { CockpitHarness } from "../helpers/cockpitHarness";
import { SIDE_PANEL_META, SIDE_PANEL_URI } from "../../src/cockpit/service";
import { TOOL_DEFINITIONS } from "../../src/mcp/tools";
import { SIDE_SETTINGS_ICON } from "../../ui/src/sidePanelIcons";
import { EN, ZH } from "../../ui/src/i18n";

const CONV_A = "aaaaaaaa-1111-4111-8111-111111111111";
const CONV_B = "bbbbbbbb-2222-4222-8222-222222222222";

interface Fixture {
  base: string;
  state: string;
  antigravity: string;
  plugins: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function tmp(prefix = "geminiron-panel-"): string {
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

function setup(env: Record<string, string | undefined> = {}): Fixture {
  const base = tmp();
  const state = path.join(base, "state");
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(state, "jobs"),
    path.join(antigravity, "brain"),
    plugins,
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new JobManager(state, {
    pluginRoot: plugins,
    appDataDir: antigravity,
    env,
    now: () => Date.now() / 1000,
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
  });
  return { base, state, antigravity, plugins, project, manager, monitor };
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  userText: string,
): void {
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
    `${JSON.stringify({
      step_index: 0,
      source: "USER",
      type: "USER_INPUT",
      content: userText,
      created_at: new Date().toISOString(),
    })}\n`,
  );
}

function seedJob(fixture: Fixture, id: string, conversationId: string): void {
  const jobDir = path.join(fixture.manager.jobsDir, id);
  fs.mkdirSync(jobDir, { recursive: true });
  fixture.manager._save_meta({
    job_id: id,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    exit_code: 0,
    task_title: `${id} task`,
    origin_conversation_id: conversationId,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    effective_cwd: fixture.project,
    created_at: Date.now() / 1000 - 60,
    finished_at: Date.now() / 1000 - 10,
    root_job_id: id,
  });
}

async function openPanel(
  srv: CockpitHarness,
  args: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = await srv.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "open_side_panel", arguments: args, _meta: meta },
  });
  return (response as any).result.structuredContent as Record<string, any>;
}

test("side panel branding is GeminIron while compat identifiers stay intact", () => {
  assert.equal(
    SIDE_PANEL_META["com.google.antigravity/ui"].entrypoints[0].title,
    "GeminIron",
  );
  assert.equal(SIDE_PANEL_URI, "ui://geminiron/side-panel.html");
  for (const tool of TOOL_DEFINITIONS) {
    assert.doesNotMatch(String(tool.description ?? ""), /Agent Flow/);
  }
  const resourcesSource = fs.readFileSync("src/cockpit/ui_bundle.ts", "utf8");
  const surfaceSource = fs.readFileSync("ui/src/app/normalize.ts", "utf8");
  const adapter = fs.readFileSync("ui/src/cockpit/sidePanelAdapter.ts", "utf8");
  assert.match(resourcesSource, /agent-flow-surface/);
  assert.match(surfaceSource, /agent-flow-surface/);
  assert.match(adapter, /"agent_flow"/);
  for (const file of [
    "plugin.json",
    "ui/build.mjs",
    "ui/src/app/shell.ts",
    "ui/src/app/stage.ts",
    "ui/package.json",
    "ui/dev/workbench.html",
    "ui/prototype-native-cockpit.html",
  ]) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /Agent Flow/);
  }
});

test("side panel uses the monochrome SVG settings icon and no Pin control", () => {
  // The adjacent header gear is SVG and emoji-free.
  assert.match(SIDE_SETTINGS_ICON, /^<svg class="side-gear-icon"/);
  assert.match(SIDE_SETTINGS_ICON, /viewBox="0 0 24 24"/);
  assert.match(SIDE_SETTINGS_ICON, /width="14" height="14"/);
  assert.match(SIDE_SETTINGS_ICON, /stroke="currentColor"/);
  assert.match(SIDE_SETTINGS_ICON, /stroke-width="1.8"/);
  assert.match(SIDE_SETTINGS_ICON, /aria-hidden="true"/);

  const source = fs.readFileSync("ui/src/sidePanel.ts", "utf8");
  assert.match(source, /\$\{SIDE_SETTINGS_ICON\}/, "the header renders the SVG gear");
  assert.doesNotMatch(source, /📌|⚙/, "no header emoji may return to the chrome");
  assert.doesNotMatch(source, /SIDE_PIN_ICON|data-side-pin|class="side-pin"/);
  assert.doesNotMatch(source, /togglePinSession|onTogglePin|panelPinned/);

  const icons = fs.readFileSync("ui/src/sidePanelIcons.ts", "utf8");
  assert.doesNotMatch(icons, /SIDE_PIN_ICON|side-pin/);

  const css = fs.readFileSync("ui/src/styles.css", "utf8");
  assert.doesNotMatch(css, /\.side-pin/);
  assert.doesNotMatch(css, /emoji/i);

  // The user-facing unbound/picker copy we touched is emoji-free, and the
  // removed Pin strings stay removed from both locales.
  for (const dict of [ZH, EN]) {
    for (const key of [
      "unbound.title",
      "unbound.body",
      "unbound.listening",
      "unbound.pick",
    ]) {
      assert.doesNotMatch(dict[key], /📌|📎|📍/, key);
    }
    assert.equal("session.pin" in dict, false);
    assert.equal("session.unpin" in dict, false);
  }
});

test("StatsView repaints immediately when the conversation or project is cleared", () => {
  const source = fs.readFileSync("ui/src/statsView.ts", "utf8");
  for (const [startMarker, endMarker] of [
    ["setConversation(", "setProjectRoot("],
    ["setProjectRoot(", "setApp("],
  ] as const) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, `StatsView.${startMarker} must exist`);
    const body = source.slice(start, end);
    assert.match(
      body,
      /this\.render\(\);\s*void this\.refresh\(\);/,
      `${startMarker} must clear, repaint, then refresh asynchronously`,
    );
  }
});
