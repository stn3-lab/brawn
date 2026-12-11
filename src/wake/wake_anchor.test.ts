import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  spawn,
  spawnSync,
} from "node:child_process";
import * as dsh from "../jobs/dsh";
import { classifyDshEvents } from "../jobs/dsh";
import * as git_ops from "../jobs/git_ops";
import * as jobs from "../jobs/jobs";
import * as pending from "./pending_completions";
import * as notifier from "./notifier";
import * as server from "../../tests/helpers/cockpitHarness";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import * as wake from "./wake_anchor";
import { buildCockpitState } from "../cockpit/cockpit_bridge";
import { ContextMonitor } from "../cockpit/context_monitor";
import {
  decide,
  isWakePromptPayload,
} from "../guard/hook_guard";
import {
  WAKE_INFLIGHT_TTL_SEC,
  beginWakeInflight,
  cancelWakeInflight,
  consumeWakeInflight,
  wakeInflightPath,
} from "../shared/panel_session";
import { readConversationBinding, resolveBindingScope } from "./conversation_binding";
import {
  tmp,
  cleanup,
  callTool,
  initRepo,
} from "../../tests/helpers/serverHarness";
/// <reference lib="dom" />

const TEST_HUB = {
  httpPort: 57334,
  csrfToken: "test-csrf-never-persisted",
  pid: process.pid,
  httpsPort: 57333,
  lsVersion: "2.39.0",
  hubFile: null,
  projectId: null,
  workspace: null,
};

function testTarget() {
  return {
    hub: TEST_HUB,
    hubs: [TEST_HUB],
    target: TEST_HUB,
    reason: "single_live" as const,
    ownerPid: TEST_HUB.pid,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };
}


(() => {
type Dict = Record<string, any>;

function tmp(prefix = "geminiron-review-"): string {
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

function git(repo: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function initRepo(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Tester");
  fs.writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  git(repo, "add", "app.txt");
  git(repo, "commit", "-m", "init");
  return repo;
}

function seedMeta(manager: jobs.JobManager, meta: Dict): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, "", "utf8");
  manager._save_meta({
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: 1000,
    finished_at: 1100,
    exit_code: 0,
    session_id: null,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  });
}

function pendingItem(id: string, conversationId: string, createdAt = 1000): pending.PendingCompletion {
  return {
    id,
    job_id: id,
    conversation_id: conversationId,
    batch_id: null,
    task_title: id,
    status: "completed",
    summary: id,
    message: `[GeminIron] ${id} completed`,
    created_at: createdAt,
    wake_deferred_at: createdAt,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
  };
}

async function callTool(
  srv: server.CockpitHarness,
  name: string,
  args: Dict = {},
): Promise<Dict> {
  const response = await srv.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.ok(response, "expected a JSON-RPC response");
  return response as Dict;
}

function textContent(response: Dict): Dict {
  return JSON.parse(response.result.content[0].text);
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

// ---------------------------------------------------------------------------
// B1: explicit session scope must never be downgraded by project/batch hints
// ---------------------------------------------------------------------------


test("M1 wake anchors require a readable transcript and real timestamps", () => {
  const appDataDir = tmp();
  try {
    const conversation = "cccccccc-3333-4444-a555-666677778888";
    const target = wake.wakeTranscriptPath(conversation, appDataDir);

    // Missing transcript: no anchor at all.
    assert.equal(wake.readWakeAnchor(conversation, { appDataDir, cache: false }), null);

    // USER_INPUT without a timestamp must keep last_user_ts null; filling it with
    // the read-time clock would look like a new user turn.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `${JSON.stringify({ type: "USER_INPUT", content: "no timestamp" })}\n`,
      "utf8",
    );
    const noStamp = wake.readWakeAnchor(conversation, { appDataDir, cache: false });
    assert.ok(noStamp);
    assert.equal(noStamp.user_turns, 1);
    assert.equal(noStamp.last_user_ts, null);
    assert.equal(noStamp.reliable, true);

    // Missing/null anchors and unreliable anchors always fall back to a normal
    // (non-deferred) wake-up.
    assert.equal(wake.wakeAnchorAdvanced(null, noStamp), false);
    assert.equal(wake.wakeAnchorAdvanced(noStamp, null), false);
    assert.equal(
      wake.wakeAnchorAdvanced(
        { ...noStamp, reliable: false },
        { ...noStamp, user_turns: 2, reliable: false },
      ),
      false,
    );

    // Turn count wins; timestamps are only compared when both are real.
    assert.equal(
      wake.wakeAnchorAdvanced(noStamp, { ...noStamp, user_turns: 2 }),
      true,
    );
    assert.equal(
      wake.wakeAnchorAdvanced(
        { ...noStamp, last_user_ts: 1000 },
        { ...noStamp, last_user_ts: 1001 },
      ),
      true,
    );
    assert.equal(wake.wakeAnchorAdvanced(noStamp, { ...noStamp }), false);
  } finally {
    cleanup(appDataDir);
  }
});

// ---------------------------------------------------------------------------
// M2 + M6: report exactly the delivered batch in one merged wake-up
// ---------------------------------------------------------------------------

test("M7 transient denied tool results recover when the final is clean", () => {
  const recovered = classifyDshEvents([
    { type: "tool_result", callId: "perm", status: "denied", result: "permission denied" },
    { type: "status", phase: "turn_end", reason: { kind: "completed" } },
    { type: "final", reason: { kind: "completed" }, text: "recovered" },
  ]);
  assert.equal(recovered.failed, false);
  assert.equal(recovered.failureReason, null);

  // An explicit review verdict remains fatal even with a clean final.
  const reviewDenied = classifyDshEvents([
    { type: "tool_result", callId: "review", review: { decision: "denied" }, result: "no" },
    { type: "final", reason: { kind: "completed" }, text: "done" },
  ]);
  assert.equal(reviewDenied.failed, true);
  assert.equal(reviewDenied.failureReason, "AUTO_REVIEW_DENIED");

  // A bare denial with no clean completion is still a failure.
  const neverRecovered = classifyDshEvents([
    { type: "tool_result", callId: "perm", status: "denied", result: "permission denied" },
  ]);
  assert.equal(neverRecovered.failed, true);
  assert.equal(neverRecovered.failureReason, "AUTO_REVIEW_DENIED");
});

// ---------------------------------------------------------------------------
// M9: non-ASCII paths stay readable in git status/diff/numstat
// ---------------------------------------------------------------------------
})();

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 8, 9, 10, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;
const CONV_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CONV_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function tmp(prefix = "geminiron-hijack-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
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
    path.join(antigravity, "mcp"),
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

function seedJob(fixture: Fixture, meta: Dict): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const full: Dict = {
    executor: "dsh",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 60,
    finished_at: NOW_SEC - 20,
    exit_code: 0,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-hijack",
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

async function openPanel(srv: CockpitHarness, args: Dict = {}): Promise<Dict> {
  const response = await srv.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "open_side_panel", arguments: args },
  });
  assert.equal(response?.result?.isError, false);
  return response?.result?.structuredContent as Dict;
}

function hookEnv(stateDir: string): Record<string, string> {
  return { PLUGIN_DATA: stateDir };
}

function panelSnapshot(stateDir: string): Dict | null {
  const scope = resolveBindingScope({ conversationId: CONV_A });
  const binding = readConversationBinding(stateDir, {
    scopeKey: scope.scopeKey,
    positiveOwner: () => true,
  });
  return binding
    ? { latest: { conversation_id: binding.conversation_id, cause: "user_prompt" } }
    : null;
}

/* ------------------------------------------------------------------ *
 * 1. Session B tool call + Stop must not bind A's unbound panel
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 2. Notifier wake-in-flight marker + PreInvocation consumption
 * ------------------------------------------------------------------ */

test("the notifier records a wake token before delivery and a failed delivery removes it", async () => {
  const fixture = setup();
  try {
    const conversation = "cccccccc-3333-4333-8333-cccccccccccc";
    const appDataDir = tmp();
    const jobDir = path.join(fixture.state, "jobs", "dsh-010203-abcd");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "meta.json"),
      JSON.stringify({
        job_id: "dsh-010203-abcd",
        status: "completed",
        task_title: null,
        batch_id: null,
        exit_code: 0,
        origin_conversation_id: conversation,
        worktree: { branch: "geminiron/x" },
        notified_at: null,
        finished_at: NOW_SEC - 1,
        wake_anchor: null,
      }),
    );

    // Successful delivery: the token is present DURING delivery, then consumed
    // by the target's PreInvocation hook.
    let tokenDuringDelivery = false;
    const sent = await notifier.runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
      stateDir: fixture.state,
      appDataDir,
      deliver: async () => {
        tokenDuringDelivery = consumeWakeInflight(fixture.state, conversation);
        return { ok: true, detail: "" };
      },
    });
    assert.equal(sent.sent.length, 1);
    assert.equal(tokenDuringDelivery, true, "the token exists before the prompt arrives");

    // Failed delivery: the marker is rolled back so a later real prompt is safe.
    const failedJob = path.join(fixture.state, "jobs", "dsh-040506-abcd");
    fs.mkdirSync(failedJob, { recursive: true });
    fs.writeFileSync(
      path.join(failedJob, "meta.json"),
      JSON.stringify({
        job_id: "dsh-040506-abcd",
        status: "completed",
        origin_conversation_id: conversation,
        worktree: { branch: "geminiron/y" },
        notified_at: null,
        finished_at: NOW_SEC - 1,
        wake_anchor: null,
      }),
    );
    const failed = await notifier.runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
      stateDir: fixture.state,
      appDataDir,
      deliver: async () => ({ ok: false, detail: "language server down" }),
    });
    assert.equal(failed.sent.length, 0);
    assert.equal(
      fs.existsSync(wakeInflightPath(fixture.state)),
      true,
      "the marker file exists but holds no token for this conversation",
    );
    assert.equal(
      consumeWakeInflight(fixture.state, conversation),
      false,
      "a failed delivery never leaves a token behind",
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("wake tokens are per-conversation, TTL-bounded and consumed FIFO", () => {
  const stateDir = tmp();
  try {
    assert.equal(consumeWakeInflight(stateDir, CONV_A), false, "no token, no consumption");
    const token = beginWakeInflight(stateDir, CONV_A, NOW_SEC);
    assert.ok(token);
    assert.equal(
      consumeWakeInflight(stateDir, CONV_B, NOW_SEC),
      false,
      "tokens are per-conversation",
    );
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), true);
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), false, "consumed once only");

    // Expired tokens are pruned and can never authorize a later prompt.
    beginWakeInflight(stateDir, CONV_A, NOW_SEC);
    assert.equal(
      consumeWakeInflight(stateDir, CONV_A, NOW_SEC + WAKE_INFLIGHT_TTL_SEC + 1),
      false,
    );
  } finally {
    cleanup(stateDir);
  }
});

test("overlapping wakes are preserved: one token per consume, null cancel is a no-op", () => {
  const stateDir = tmp();
  try {
    // Back-to-back completions in the SAME conversation: both tokens must
    // survive so each later PreInvocation can consume exactly one.
    const first = beginWakeInflight(stateDir, CONV_A, NOW_SEC);
    const second = beginWakeInflight(stateDir, CONV_A, NOW_SEC);
    assert.ok(first && second);
    assert.notEqual(first, second);

    // A null/empty cancel must never wildcard-delete other pending wakes.
    assert.equal(cancelWakeInflight(stateDir, CONV_A, null), false);
    assert.equal(cancelWakeInflight(stateDir, CONV_A, ""), false);
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), true, "oldest consumed");
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), true, "second still pending");
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), false, "queue is empty");

    // An exact-token cancel removes only that token.
    const keep = beginWakeInflight(stateDir, CONV_A, NOW_SEC);
    const drop = beginWakeInflight(stateDir, CONV_A, NOW_SEC);
    assert.ok(keep && drop);
    assert.equal(cancelWakeInflight(stateDir, CONV_A, drop), true);
    assert.equal(cancelWakeInflight(stateDir, CONV_A, drop), false, "already removed");
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), true);
    assert.equal(consumeWakeInflight(stateDir, CONV_A, NOW_SEC), false);
  } finally {
    cleanup(stateDir);
  }
});

test("human prose mentioning [GeminIron] mid-sentence is a genuine user_prompt", () => {
  const stateDir = tmp();
  try {
    const payload = {
      hookEventName: "PreInvocation",
      conversationId: CONV_A,
      workspaceRoot: "/work/a",
      prompt: "为什么 [GeminIron] 的侧栏不显示？",
    };
    // Mid-sentence product mentions are NOT wake headers.
    assert.equal(isWakePromptPayload(payload), false);
    decide(payload, { PLUGIN_DATA: stateDir });
    const snap = panelSnapshot(stateDir);
    assert.equal(snap?.latest?.conversation_id, CONV_A);
    assert.equal(snap?.latest?.cause, "user_prompt", "human prose must still bind");

    // Real structured wake messages (single + batch) still match their exact
    // first-line prefix.
    assert.equal(
      isWakePromptPayload({ prompt: "[GeminIron] dsh-010203-abcd completed（dsh-010203-abcd, exit 0）" }),
      true,
    );
    assert.equal(
      isWakePromptPayload({ prompt: "[GeminIron] 2 个子任务已结束：\n- one" }),
      true,
    );
    // A header on a later line is prose/context, not the wake preamble.
    assert.equal(
      isWakePromptPayload({ prompt: "look here\n[GeminIron] dsh-010203-abcd completed" }),
      false,
    );
  } finally {
    cleanup(stateDir);
  }
});
})();
