// Plan A panel/session binding behavior: explicit conversation provenance,
// process-memory side-panel binding, two-window isolation and the defensive
// null-origin safety net.

import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { JobManager } from "../../src/jobs/jobs";
import { CockpitHarness } from "../helpers/cockpitHarness";
import { sleepCommand } from "../helpers/fakeCli";
import { callTool, content, cleanup, tmp, waitFor, writeJob } from "../helpers/serverHarness";

const CONV_DANCE = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CONV_DOUYIN = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CONV_CHAT_B = "cccccccc-3333-4333-8333-cccccccccccc";

const SCOPE_A = "ls:111:6111";
const SCOPE_B = "ls:222:6222";
const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

type Dict = Record<string, any>;

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  projectA: string;
  projectB: string;
  managerA: JobManager;
  managerB: JobManager;
  monitor: ContextMonitor;
}

function setup(env: Record<string, string> = {}): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  let projectA = path.join(base, "project-a");
  let projectB = path.join(base, "project-b");
  for (const dir of [
    path.join(antigravity, "brain"),
    plugins,
    path.join(state, "jobs"),
    projectA,
    projectB,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  projectA = fs.realpathSync(projectA);
  projectB = fs.realpathSync(projectB);
  const manager = (scopeKey: string, pid: number, port: number): JobManager =>
    new JobManager(state, {
      pluginRoot: plugins,
      appDataDir: antigravity,
      now: () => NOW_SEC,
      env,
      lsIdentity: { scopeKey, pid, httpPort: port },
      // Deterministic fake executor: dispatch returns a job immediately and
      // never touches a real agent CLI.
      buildCliCommand: () => sleepCommand(0.02),
    });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return {
    base,
    antigravity,
    plugins,
    state,
    projectA,
    projectB,
    managerA: manager(SCOPE_A, 111, 6111),
    managerB: manager(SCOPE_B, 222, 6222),
    monitor,
  };
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  title: string,
  ageMs = 60_000,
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
      content: title,
      created_at: new Date(NOW_MS - ageMs).toISOString(),
    })}\n`,
    "utf8",
  );
}

async function call(server: CockpitHarness, name: string, args: Dict = {}): Promise<Dict> {
  const response = await callTool(server, name, args);
  assert.equal(response.result.isError, false, JSON.stringify(response.result));
  const structured = response.result.structuredContent;
  return (structured ?? content(response)) as Dict;
}

async function open(server: CockpitHarness, args: Dict = {}): Promise<Dict> {
  return call(server, "open_side_panel", args);
}

async function callWithMeta(
  server: CockpitHarness,
  name: string,
  args: Dict,
  meta: Dict,
): Promise<Dict> {
  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args, _meta: meta },
  });
  assert.equal(response?.result?.isError, false, JSON.stringify(response?.result));
  const structured = response?.result?.structuredContent;
  return (structured ??
    JSON.parse(response?.result?.content?.[0]?.text ?? "{}")) as Dict;
}

async function settle(manager: JobManager, jobId: string): Promise<Dict> {
  await waitFor(() => manager.loadMeta(jobId).status !== "running", 5000);
  await manager.waitOrPoll([jobId], 5);
  return manager.loadMeta(jobId);
}

test("dispatch_task uses the explicit conversation even with a stale startup id and days of idle", async () => {
  // Startup env says `douyin`, but the user is in the `dance` chat.
  const fixture = setup({ ANTIGRAVITY_CONVERSATION_ID: CONV_DOUYIN });
  try {
    const srv = new CockpitHarness(fixture.managerA, fixture.monitor);
    const dance = await call(srv, "dispatch_task", {
      prompt: "dance work",
      cwd: fixture.projectA,
      conversation_id: CONV_DANCE,
      task_title: "dance",
      batch_id: "b",
      phase: "execute",
      assignment_reason: "explicit id",
    });
    const douyin = await call(srv, "dispatch_task", {
      prompt: "douyin work",
      cwd: fixture.projectA,
      conversation_id: CONV_DOUYIN,
      task_title: "douyin",
      batch_id: "b",
      phase: "execute",
      assignment_reason: "explicit id",
    });

    assert.equal(fixture.managerA.loadMeta(dance.job_id).origin_conversation_id, CONV_DANCE);
    assert.equal(fixture.managerA.loadMeta(douyin.job_id).origin_conversation_id, CONV_DOUYIN);

    await settle(fixture.managerA, dance.job_id);
    await settle(fixture.managerA, douyin.job_id);
  } finally {
    cleanup(fixture.base);
  }
});

test("dispatch_task fails closed without an explicit conversation_id", async () => {
  const fixture = setup({ ANTIGRAVITY_CONVERSATION_ID: CONV_DOUYIN });
  try {
    const srv = new CockpitHarness(fixture.managerA, fixture.monitor);
    const jobsBefore = fs.readdirSync(fixture.managerA.jobsDir).sort();
    const worktreesBefore = fs.readdirSync(fixture.managerA.worktreesDir).sort();

    const bare = await callTool(srv, "dispatch_task", {
      prompt: "must not guess",
      cwd: fixture.projectA,
      task_title: "no provenance",
    });
    assert.equal(bare.result.isError, true, JSON.stringify(bare.result));
    assert.match(String(bare.result.content?.[0]?.text), /conversation_id/);

    // A host `_meta` cascade id and an in-memory panel open are not substitutes
    // for the required argument: neither may silently supply provenance.
    const metaOnly = await srv.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "dispatch_task",
        arguments: { prompt: "meta cannot guess", cwd: fixture.projectA },
        _meta: { cascadeId: CONV_DANCE },
      },
    });
    assert.equal(metaOnly?.result?.isError, true, JSON.stringify(metaOnly?.result));
    assert.match(String(metaOnly?.result?.content?.[0]?.text), /conversation_id/);

    await open(srv, {
      conversation_id: CONV_CHAT_B,
      project_root: fixture.projectA,
    });
    const panelOnly = await callTool(srv, "dispatch_task", {
      prompt: "panel cannot guess",
      cwd: fixture.projectA,
    });
    assert.equal(panelOnly.result.isError, true, JSON.stringify(panelOnly.result));

    for (const malformed of ["auto", "../bad", "bad id"]) {
      const rejected = await callTool(srv, "dispatch_task", {
        prompt: "malformed cannot guess",
        cwd: fixture.projectA,
        conversation_id: malformed,
      });
      assert.equal(
        rejected.result.isError,
        true,
        `${malformed}: ${JSON.stringify(rejected.result)}`,
      );
      assert.match(String(rejected.result.content?.[0]?.text), /conversation_id/);
    }

    assert.deepEqual(
      fs.readdirSync(fixture.managerA.jobsDir).sort(),
      jobsBefore,
      "a rejected dispatch must create zero job directories",
    );
    assert.deepEqual(
      fs.readdirSync(fixture.managerA.worktreesDir).sort(),
      worktreesBefore,
      "a rejected dispatch must create zero worktrees",
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("resume_task inherits the parent origin or accepts an explicit conversation", async () => {
  const fixture = setup();
  try {
    writeJob(fixture.managerA, {
      job_id: "parent-job",
      executor: "dsh",
      role: "implementer",
      status: "completed",
      session_id: "parent-session",
      effective_cwd: fixture.projectA,
      project_root: fixture.projectA,
      origin_conversation_id: CONV_DANCE,
      created_at: NOW_SEC - 120,
      finished_at: NOW_SEC - 60,
    });
    const srv = new CockpitHarness(fixture.managerA, fixture.monitor);
    const jobsBefore = fs.readdirSync(fixture.managerA.jobsDir).sort();

    for (const malformed of ["auto", "../bad"]) {
      const rejected = await callTool(srv, "resume_task", {
        job_id: "parent-job",
        prompt: "malformed resume",
        conversation_id: malformed,
      });
      assert.equal(rejected.result.isError, true, JSON.stringify(rejected.result));
      assert.match(String(rejected.result.content?.[0]?.text), /conversation_id/);
    }
    assert.deepEqual(
      fs.readdirSync(fixture.managerA.jobsDir).sort(),
      jobsBefore,
      "a rejected resume must create no job directory",
    );

    const inherited = await call(srv, "resume_task", {
      job_id: "parent-job",
      prompt: "follow-up",
    });
    assert.equal(
      fixture.managerA.loadMeta(inherited.job_id).origin_conversation_id,
      CONV_DANCE,
    );
    await settle(fixture.managerA, inherited.job_id);

    const explicit = await call(srv, "resume_task", {
      job_id: "parent-job",
      prompt: "other chat follow-up",
      conversation_id: CONV_DOUYIN,
    });
    assert.equal(
      fixture.managerA.loadMeta(explicit.job_id).origin_conversation_id,
      CONV_DOUYIN,
    );
    await settle(fixture.managerA, explicit.job_id);
  } finally {
    cleanup(fixture.base);
  }
});

test("an unbound panel never inherits global active_context or latest/by_project", async () => {
  const fixture = setup();
  try {
    const now = Math.floor(NOW_SEC);
    fs.writeFileSync(
      path.join(fixture.state, "active_context.json"),
      JSON.stringify({ project_root: fixture.projectA, project_name: "project-a", batch_id: null, updated_at: now }),
    );
    const leaked = {
      conversation_id: CONV_DANCE,
      at: now,
      scope_key: SCOPE_A,
      project_root: fixture.projectA,
    };
    fs.writeFileSync(
      path.join(fixture.state, "active_conversation.json"),
      JSON.stringify({
        version: 2,
        conversation_id: CONV_DANCE,
        at: now,
        latest: leaked,
        by_project: { [fixture.projectA]: leaked },
      }),
    );

    const srvB = new CockpitHarness(fixture.managerB, fixture.monitor);
    const opened = await open(srvB, {});
    assert.equal(opened.session.unbound, true);
    assert.equal(opened.session.conversation_id, null);
    assert.equal(opened.panel_open, null);

    const poll = await call(srvB, "app_job_action", {
      action: "get_cockpit_state",
      scope: "session",
    });
    assert.equal(poll.session.unbound, true);
    assert.equal(poll.session.conversation_id, null);
  } finally {
    cleanup(fixture.base);
  }
});

test("bare open_side_panel stays unbound with frame-1 recent_sessions and binds only on a newer panel_open seq", async () => {
  const fixture = setup();
  try {
    writeTranscript(fixture, CONV_CHAT_B, "Chat B", 10_000);
    const srv = new CockpitHarness(fixture.managerA, fixture.monitor);

    const opened = await open(srv, {});
    assert.equal(opened.session.unbound, true);
    assert.equal(opened.session.conversation_id, null);
    assert.ok(
      opened.session.recent_sessions.some(
        (entry: Dict) => entry.conversation_id === CONV_CHAT_B,
      ),
      "frame 1 must already offer the recent sessions",
    );
    assert.equal(opened.panel_open, null);

    // A poll with no conversation id must not jump to an old session, and it
    // must not follow this window's panel-open state either.
    const poll = await call(srv, "app_job_action", {
      action: "get_cockpit_state",
      scope: "session",
    });
    assert.equal(poll.session.unbound, true);
    assert.equal(poll.session.conversation_id, null);

    // The main session in THIS window explicitly opens the panel for Chat B.
    const bound = await open(srv, {
      conversation_id: CONV_CHAT_B,
      project_root: fixture.projectA,
      batch_id: "b",
    });
    assert.equal(bound.session.unbound, false);
    assert.equal(bound.session.conversation_id, CONV_CHAT_B);
    assert.equal(bound.session.pinned, false);
    assert.equal(bound.panel_open.conversation_id, CONV_CHAT_B);
    assert.equal(bound.panel_open.seq, 1);

    // App polls now name the exact conversation and see it.
    const exact = await call(srv, "app_job_action", {
      action: "get_cockpit_state",
      scope: "session",
      conversation_id: CONV_CHAT_B,
    });
    assert.equal(exact.session.conversation_id, CONV_CHAT_B);
    assert.equal(exact.panel_open.seq, 1);

    // A bare poll is still unbound; the UI binds from `panel_open`, not from a
    // server-side guess.
    const stillUnbound = await call(srv, "app_job_action", {
      action: "get_cockpit_state",
      scope: "session",
    });
    assert.equal(stillUnbound.session.unbound, true);
    assert.equal(stillUnbound.session.conversation_id, null);
    assert.equal(stillUnbound.panel_open.seq, 1);

    // The dashboard endpoint follows the same rule: unbound means empty, not
    // the sticky project's or the last session's jobs.
    const dashboard = await call(srv, "app_get_dashboard_state", {
      scope: "session",
    });
    assert.equal(dashboard.session.unbound, true);
    assert.equal(dashboard.session.conversation_id, null);
    assert.deepEqual(dashboard.jobs, []);
    assert.equal(dashboard.panel_open.seq, 1);
  } finally {
    cleanup(fixture.base);
  }
});

test("unbound context/trajectory reads never fall through to an unprojected conversation", async () => {
  const fixture = setup();
  try {
    // A recent, unprojected transcript is exactly the fallback that used to
    // leak into an unbound panel when the sentinel missed.
    writeTranscript(fixture, CONV_DANCE, "Unprojected chat");
    const srv = new CockpitHarness(fixture.managerA, fixture.monitor);

    const context = await call(srv, "app_context_monitor_action", {
      action: "refresh",
    });
    assert.equal(context.unbound, true);
    assert.equal(context.active_conversation_id, null);

    const trajectory = await call(srv, "app_trajectory_action", {
      action: "refresh",
    });
    assert.equal(trajectory.unbound, true);
    assert.equal(trajectory.conversation_id, null);
    assert.deepEqual(trajectory.turns, []);
  } finally {
    cleanup(fixture.base);
  }
});

test("two MCP windows keep completely independent in-memory panel_open state", async () => {
  const fixture = setup();
  try {
    writeTranscript(fixture, CONV_DANCE, "Dance", 60_000);
    writeTranscript(fixture, CONV_DOUYIN, "Douyin", 30_000);
    const srvA = new CockpitHarness(fixture.managerA, fixture.monitor);
    const srvB = new CockpitHarness(fixture.managerB, fixture.monitor);

    const a = await open(srvA, {
      conversation_id: CONV_DANCE,
      project_root: fixture.projectA,
    });
    const b = await open(srvB, {
      conversation_id: CONV_DOUYIN,
      project_root: fixture.projectB,
    });
    assert.equal(a.panel_open.conversation_id, CONV_DANCE);
    assert.equal(a.panel_open.seq, 1);
    assert.equal(b.panel_open.conversation_id, CONV_DOUYIN);
    assert.equal(b.panel_open.seq, 1, "each process starts its own sequence");

    const aAgain = await open(srvA, {
      conversation_id: CONV_CHAT_B,
      project_root: fixture.projectA,
    });
    assert.equal(aAgain.panel_open.seq, 2);
    assert.equal(fixture.managerB.panelOpenState()?.seq, 1);
    assert.equal(fixture.managerB.panelOpenState()?.conversationId, CONV_DOUYIN);
  } finally {
    cleanup(fixture.base);
  }
});

test("a null-origin running job with this window's LS pid and project is still surfaced", async () => {
  const fixture = setup();
  try {
    writeJob(
      fixture.managerA,
      {
        job_id: "legacy-job",
        status: "running",
        origin_conversation_id: null,
        origin_ls: { pid: 111, http_port: 6111 },
        project_root: fixture.projectA,
        project_name: path.basename(fixture.projectA),
        created_at: NOW_SEC - 60,
      },
      "",
      "still running",
    );
    const srvA = new CockpitHarness(fixture.managerA, fixture.monitor);
    const fromA = await call(srvA, "app_job_action", {
      action: "get_cockpit_state",
      scope: "session",
      conversation_id: CONV_DANCE,
      project_root: fixture.projectA,
    });
    assert.deepEqual(
      fromA.dashboard.jobs.map((job: Dict) => job.job_id),
      ["legacy-job"],
      "the running legacy job belongs to this window",
    );

    const srvB = new CockpitHarness(fixture.managerB, fixture.monitor);
    const fromB = await call(srvB, "app_job_action", {
      action: "get_cockpit_state",
      scope: "session",
      conversation_id: CONV_DANCE,
      project_root: fixture.projectA,
    });
    assert.equal(
      fromB.dashboard.jobs.length,
      0,
      "another window's LS pid must not inherit the job",
    );
  } finally {
    cleanup(fixture.base);
  }
});
