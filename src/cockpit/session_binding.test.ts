// Side-panel binding regression suite: explicit/oversight-free conversation
// binding, hook-intent ownership, and read-only poll hygiene.

import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ContextMonitor } from "./context_monitor";
import * as jobs from "../jobs/jobs";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import {
  PANEL_OPEN_INTENT_TTL_SEC,
  beginWakeInflight,
  clearWakeActivity,
  freshPanelOpenIntent,
  hasRecentWakeActivity,
  hasWakeInflight,
  panelOpenIntentPath,
  readPanelActiveSessions,
  recordPanelActiveSession,
  recordPanelOpenIntent,
  recordWakeActivity,
} from "../shared/panel_session";
import { decide } from "../guard/hook_guard";

type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;
const CONV_A = "11111111-1111-4111-8111-111111111111";
const CONV_B = "22222222-2222-4222-8222-222222222222";

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: jobs.JobManager;
  monitor: ContextMonitor;
}

function tmp(prefix = "geminiron-session-"): string {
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

function setup(): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  let project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  project = fs.realpathSync(project);
  const manager = new jobs.JobManager(state, {
    pluginRoot: plugins,
    appDataDir: antigravity,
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

function writeTranscript(fixture: Fixture, conversationId: string, title: string): void {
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
      content: title,
      created_at: new Date(NOW_MS - 60_000).toISOString(),
    })}\n`,
    "utf8",
  );
}

function seedJob(fixture: Fixture, meta: Dict): void {
  const jobId = String(meta.job_id);
  const dir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(dir, { recursive: true });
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
    stdout_path: path.join(dir, "stdout.log"),
    stderr_path: path.join(dir, "stderr.log"),
    last_msg_path: path.join(dir, "last_message.md"),
    ...meta,
  };
  fs.writeFileSync(full.stdout_path, "", "utf8");
  fs.writeFileSync(full.stderr_path, "", "utf8");
  fs.writeFileSync(full.last_msg_path, "", "utf8");
  fixture.manager._save_meta(full);
}

async function callTool(
  srv: CockpitHarness,
  name: string,
  args: Dict = {},
  meta: Dict = {},
): Promise<Dict> {
  const response = await srv.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args, _meta: meta },
  });
  assert.equal(response?.result?.isError, false, JSON.stringify(response?.result));
  return response?.result?.structuredContent as Dict;
}

async function openPanel(
  srv: CockpitHarness,
  args: Dict = {},
  meta: Dict = {},
): Promise<Dict> {
  return callTool(srv, "open_side_panel", args, meta);
}

test("panel_open_intent is short-lived, project-matched and absent by default", () => {
  const fixture = setup();
  try {
    // Read-only app polls never write an intent.
    const env = { GEMINIRON_STATE_DIR: fixture.state } as NodeJS.ProcessEnv;
    assert.equal(
      decide(
        {
          hookEventName: "PreToolUse",
          conversationId: CONV_A,
          toolCall: {
            name: "call_mcp_tool",
            args: {
              ServerName: "geminiron_geminiron_bridge",
              ToolName: "app_job_action",
              Arguments: JSON.stringify({ action: "get_cockpit_state" }),
            },
          },
        },
        { ...process.env, ...env },
      ),
      null,
    );
    assert.equal(fs.existsSync(panelOpenIntentPath(fixture.state)), false);

    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC,
    });
    const fresh = freshPanelOpenIntent(fixture.state, {
      now: NOW_SEC + 1,
      projectRoot: fixture.project,
    });
    assert.equal(fresh?.conversation_id, CONV_A);

    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC,
    });
    assert.equal(
      freshPanelOpenIntent(fixture.state, {
        now: NOW_SEC + PANEL_OPEN_INTENT_TTL_SEC + 1,
        projectRoot: fixture.project,
      }),
      null,
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("open_side_panel binds to this call's fresh PreToolUse intent", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, { job_id: "job-a", origin_conversation_id: CONV_A });
    seedJob(fixture, {
      job_id: "job-b",
      origin_conversation_id: CONV_B,
      created_at: NOW_SEC - 10,
      finished_at: NOW_SEC - 1,
    });
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC,
    });

    const payload = await openPanel(srv, { project_root: fixture.project });
    assert.equal(payload.session.conversation_id, CONV_A);
    assert.equal(payload.session.source, "host");
    assert.equal(payload.session.pinned, false);
    assert.equal(payload.session.unbound, false);
    assert.equal(payload.panel_open.conversation_id, CONV_A);
    assert.deepEqual(
      payload.jobs.map((job: Dict) => job.job_id),
      ["job-a"],
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("a host _meta open also consumes its hook intent so a later bare + open stays unbound", async () => {
  const fixture = setup();
  try {
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC,
      ownerPpid: process.ppid,
    });

    const bound = await openPanel(
      srv,
      { project_root: fixture.project },
      { cascadeId: CONV_A },
    );
    assert.equal(bound.session.conversation_id, CONV_A);
    assert.equal(bound.session.source, "host");
    assert.equal(
      freshPanelOpenIntent(fixture.state, {
        now: NOW_SEC + 1,
        consume: false,
        conversationId: CONV_A,
      }),
      null,
      "the host-open path must clear the stale matching intent",
    );

    const bare = await openPanel(srv, {});
    assert.equal(bare.session.unbound, true);
    assert.equal(bare.session.conversation_id, null);
  } finally {
    cleanup(fixture.base);
  }
});

test("a human PreInvocation clears the wake marker so the next open binds normally", async () => {
  const fixture = setup();
  try {
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    // A completion wake turn leaves its 5-minute activity marker behind.
    recordWakeActivity(fixture.state, CONV_A, NOW_SEC);
    assert.equal(hasRecentWakeActivity(fixture.state, CONV_A, NOW_SEC), true);

    const wake = await openPanel(srv, {
      conversation_id: CONV_A,
      project_root: fixture.project,
    });
    assert.equal(wake.wake_turn, true);
    assert.equal(wake.panel_open_updated, false);

    // A real human prompt in the same conversation must clear that marker.
    const env = { ...process.env, PLUGIN_DATA: fixture.state };
    assert.equal(
      decide(
        {
          hookEventName: "PreInvocation",
          conversationId: CONV_A,
          prompt: "continue with the next change",
        },
        env,
      ),
      null,
    );
    assert.equal(hasRecentWakeActivity(fixture.state, CONV_A, NOW_SEC), false);

    const humanOpen = await openPanel(srv, {
      conversation_id: CONV_A,
      project_root: fixture.project,
    });
    assert.equal(humanOpen.wake_turn, false);
    assert.equal(humanOpen.panel_open_updated, true);
    assert.equal(humanOpen.panel_open.conversation_id, CONV_A);
    assert.equal(humanOpen.panel_open.seq, 1);

    // A stale in-flight wake token for a human turn is cleared too.
    beginWakeInflight(fixture.state, CONV_B, NOW_SEC);
    assert.equal(hasWakeInflight(fixture.state, CONV_B, NOW_SEC), true);
    assert.equal(clearWakeActivity(fixture.state, CONV_B), true);
    assert.equal(hasWakeInflight(fixture.state, CONV_B, NOW_SEC), false);
  } finally {
    cleanup(fixture.base);
  }
});

test("an explicit open consumes its matching hook intent so a later bare + open stays unbound", async () => {
  const fixture = setup();
  try {
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC,
      ownerPpid: process.ppid,
    });

    const explicit = await openPanel(srv, {
      conversation_id: CONV_A,
      project_root: fixture.project,
    });
    assert.equal(explicit.session.conversation_id, CONV_A);
    assert.equal(
      freshPanelOpenIntent(fixture.state, {
        now: NOW_SEC + 1,
        consume: false,
        conversationId: CONV_A,
      }),
      null,
      "the explicit open must clear the stale matching intent",
    );

    const bare = await openPanel(srv, {});
    assert.equal(bare.session.unbound, true);
    assert.equal(bare.session.conversation_id, null);
  } finally {
    cleanup(fixture.base);
  }
});

test("a wake-turn open reports wake_turn and never advances panel_open", async () => {
  const fixture = setup();
  try {
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    beginWakeInflight(fixture.state, CONV_A, NOW_SEC);
    const wake = await openPanel(srv, {
      conversation_id: CONV_A,
      project_root: fixture.project,
    });
    assert.equal(wake.wake_turn, true);
    assert.equal(wake.panel_open_updated, false);
    assert.equal(wake.panel_open, null);
    assert.equal(wake.session.conversation_id, CONV_A);

    // The next non-wake open (a different conversation) advances the
    // in-memory sequence exactly once.
    const normal = await openPanel(srv, {
      conversation_id: CONV_B,
      project_root: fixture.project,
    });
    assert.equal(normal.wake_turn, false);
    assert.equal(normal.panel_open_updated, true);
    assert.equal(normal.panel_open.conversation_id, CONV_B);
    assert.equal(normal.panel_open.seq, 1);
  } finally {
    cleanup(fixture.base);
  }
});

test("a bare `+` open stays unbound, writes no tracker and offers recent sessions", async () => {
  const fixture = setup();
  try {
    writeTranscript(fixture, CONV_B, "Beta");
    seedJob(fixture, { job_id: "job-b", origin_conversation_id: CONV_B });
    recordPanelActiveSession(fixture.state, {
      conversationId: CONV_B,
      projectRoot: fixture.project,
      source: "hook",
      now: NOW_SEC,
    });
    const before = readPanelActiveSessions(fixture.state);
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);

    const payload = await openPanel(srv, {});
    assert.equal(payload.session.conversation_id, null);
    assert.equal(payload.session.source, "unbound");
    assert.equal(payload.session.unbound, true);
    assert.equal(payload.session.pinned, false);
    assert.equal(payload.session.opened_at, null);
    assert.equal(payload.panel_open, null);
    assert.deepEqual(payload.jobs, []);
    assert.ok(
      payload.session.recent_sessions.some(
        (entry: Dict) => entry.conversation_id === CONV_B,
      ),
    );
    assert.deepEqual(
      readPanelActiveSessions(fixture.state),
      before,
      "a manual open must not move the human-prompt tracker",
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("explicit conversation_id outranks host _meta and a stale intent", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, { job_id: "job-a", origin_conversation_id: CONV_A });
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC,
    });

    const explicit = await openPanel(
      srv,
      { conversation_id: CONV_B },
      { cascadeId: CONV_A },
    );
    assert.equal(explicit.session.conversation_id, CONV_B);
    assert.equal(explicit.session.source, "explicit");
    assert.equal(explicit.session.pinned, false);
    assert.equal(explicit.panel_open.conversation_id, CONV_B);
    assert.deepEqual(explicit.jobs, []);

    recordPanelOpenIntent(fixture.state, {
      conversationId: CONV_A,
      projectRoot: fixture.project,
      now: NOW_SEC - PANEL_OPEN_INTENT_TTL_SEC - 30,
    });
    const stale = await openPanel(srv, { project_root: fixture.project });
    assert.equal(stale.session.unbound, true);
    assert.equal(stale.session.conversation_id, null);
    assert.equal(stale.session.pinned, false);
    assert.deepEqual(stale.jobs, []);
  } finally {
    cleanup(fixture.base);
  }
});

test("host _meta binds when no explicit id or fresh intent exists", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, { job_id: "job-a", origin_conversation_id: CONV_A });
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    const payload = await openPanel(
      srv,
      { project_root: fixture.project },
      { cascadeId: CONV_A },
    );
    assert.equal(payload.session.conversation_id, CONV_A);
    assert.equal(payload.session.source, "host");
    assert.equal(payload.panel_open.conversation_id, CONV_A);
    assert.deepEqual(
      payload.jobs.map((job: Dict) => job.job_id),
      ["job-a"],
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("read-only app polls never write panel_active_session or panel_open_intent", async () => {
  const fixture = setup();
  try {
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    const before = readPanelActiveSessions(fixture.state);
    for (const [name, args] of [
      ["app_job_action", { action: "get_cockpit_state", scope: "session" }],
      ["app_job_action", { action: "refresh", surface: "side_panel", scope: "session" }],
      ["app_get_dashboard_state", { scope: "session" }],
      ["app_context_monitor_action", { action: "refresh" }],
      ["app_trajectory_action", { action: "refresh" }],
    ] as Array<[string, Dict]>) {
      await srv.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args, _meta: { cascadeId: CONV_A } },
      });
    }
    assert.equal(fs.existsSync(panelOpenIntentPath(fixture.state)), false);
    assert.deepEqual(readPanelActiveSessions(fixture.state), before);
  } finally {
    cleanup(fixture.base);
  }
});

test("malformed/traversal conversation ids are rejected across args and _meta", async () => {
  const fixture = setup();
  try {
    const srv = new CockpitHarness(fixture.manager, fixture.monitor);
    const payload = await openPanel(
      srv,
      { conversation_id: "../../etc/passwd" },
      { cascadeId: "foo/bar" },
    );
    assert.equal(payload.session.unbound, true);
    assert.equal(payload.session.conversation_id, null);
    assert.equal(payload.panel_open, null);
  } finally {
    cleanup(fixture.base);
  }
});
