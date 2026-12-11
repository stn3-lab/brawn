import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { JobManager } from "../../src/jobs/jobs";
import { MCPServer } from "../../src/mcp/server";
import {
  SIDE_PANEL_META,
  SIDE_PANEL_URI,
  resourceDefinitions,
} from "../../src/mcp/resources";
import { TOOL_DEFINITIONS } from "../../src/mcp/tools";
import {
  freshPanelOpenIntent,
  recordPanelActiveSession,
  recordPanelOpenIntent,
} from "../../src/shared/panel_session";
import { writeConversationBinding } from "../../src/wake/conversation_binding";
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
  srv: MCPServer,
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
  const resources = resourceDefinitions();
  assert.equal(resources.length, 1);
  assert.equal(resources[0].name, "GeminIron Side Panel");
  for (const resource of resources) {
    assert.doesNotMatch(
      `${resource.name} ${resource.description}`,
      /Agent Flow/,
    );
  }
  for (const tool of TOOL_DEFINITIONS) {
    assert.doesNotMatch(String(tool.description ?? ""), /Agent Flow/);
  }
  const resourcesSource = fs.readFileSync("src/mcp/resources.ts", "utf8");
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

test("panel_open_intent is isolated per LS scope within the same project", () => {
  const stateDir = tmp();
  try {
    recordPanelOpenIntent(stateDir, {
      conversationId: CONV_A,
      projectRoot: "/tmp/shared-project",
      now: 1000,
      scopeKey: "ls:111:6111",
      ownerPpid: 111,
    });
    recordPanelOpenIntent(stateDir, {
      conversationId: CONV_B,
      projectRoot: "/tmp/shared-project",
      now: 1000,
      scopeKey: "ls:222:6222",
      ownerPpid: 222,
    });
    assert.equal(
      freshPanelOpenIntent(stateDir, {
        now: 1001,
        projectRoot: "/tmp/shared-project",
        scopeKey: "ls:111:6111",
        ownerPpid: 111,
        consume: false,
      })?.conversation_id,
      CONV_A,
    );
    assert.equal(
      freshPanelOpenIntent(stateDir, {
        now: 1001,
        projectRoot: "/tmp/shared-project",
        scopeKey: "ls:222:6222",
        ownerPpid: 222,
        consume: false,
      })?.conversation_id,
      CONV_B,
    );
    assert.equal(
      freshPanelOpenIntent(stateDir, {
        now: 1001,
        projectRoot: "/tmp/shared-project",
        scopeKey: "ls:333:6333",
        ownerPpid: 333,
        consume: false,
      }),
      null,
      "a third pane in the same project must not steal either intent",
    );
  } finally {
    cleanup(stateDir);
  }
});

test("panel_open_intent is scope-first, ppid only when scope is absent", () => {
  const stateDir = tmp();
  try {
    recordPanelOpenIntent(stateDir, {
      conversationId: CONV_A,
      projectRoot: "/tmp/shared-project",
      now: 2000,
      scopeKey: "ls:111:6111",
      ownerPpid: 555,
    });
    // Same scope, different ppid: still this window's intent.
    assert.equal(
      freshPanelOpenIntent(stateDir, {
        now: 2001,
        projectRoot: "/tmp/shared-project",
        scopeKey: "ls:111:6111",
        ownerPpid: 999,
        consume: false,
      })?.conversation_id,
      CONV_A,
    );
    // Shared ppid but a different scope must NOT match.
    assert.equal(
      freshPanelOpenIntent(stateDir, {
        now: 2001,
        projectRoot: "/tmp/shared-project",
        scopeKey: "ls:222:6222",
        ownerPpid: 555,
        consume: false,
      }),
      null,
    );
  } finally {
    cleanup(stateDir);
  }
});

test("unbound poll without project_root rejects a different scope sharing ppid", async () => {
  const fixture = setup({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6111" });
  try {
    seedJob(fixture, "job-b", CONV_B);
    const srv = new MCPServer(fixture.manager, fixture.monitor);
    await openPanel(srv, {});
    recordPanelActiveSession(fixture.state, {
      conversationId: CONV_B,
      projectRoot: fixture.project,
      source: "hook",
      now: Date.now() / 1000 + 1,
      scopeKey: "ls:999:6999",
      ownerPpid: process.ppid,
    });
    const response = await srv.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "app_job_action",
        arguments: {
          action: "refresh",
          surface: "side_panel",
          scope: "session",
        },
      },
    });
    const poll = (response as any).result.structuredContent as Record<string, any>;
    assert.equal(poll.session.unbound, true);
    assert.equal(poll.session.conversation_id, null);
    assert.deepEqual(poll.dashboard?.jobs ?? poll.jobs ?? [], []);
  } finally {
    cleanup(fixture.base);
  }
});

test("open_side_panel returns the bound title and recent_sessions", async () => {
  const fixture = setup();
  try {
    writeTranscript(fixture, CONV_A, "Alpha planning session");
    seedJob(fixture, "job-a", CONV_A);
    const srv = new MCPServer(fixture.manager, fixture.monitor);
    const payload = await openPanel(
      srv,
      { project_root: fixture.project, scope: "session" },
      { cascadeId: CONV_A },
    );
    assert.match(String(payload.session.title), /Alpha/);
    assert.ok(Array.isArray(payload.session.recent_sessions));
    const listed = payload.session.recent_sessions.find(
      (entry: any) => entry.conversation_id === CONV_A,
    );
    assert.ok(listed, "the bound conversation must be in recent_sessions");
    assert.ok(listed.job_count >= 1);
    assert.equal(listed.active, true);
  } finally {
    cleanup(fixture.base);
  }
});
