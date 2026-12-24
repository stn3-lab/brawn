import { test } from "vitest";
import assert from "node:assert/strict";

import { emptyState, type CockpitNode, type CockpitState } from "./cockpitContract";
import { HttpCockpitAdapter, type HttpCockpitHost } from "./httpAdapter";
import type { HttpDaemonClient } from "./httpClient";

function hostWith(client: Record<string, unknown>): HttpCockpitHost {
  return {
    client: client as unknown as HttpDaemonClient,
    cockpitState: () => null,
    refresh: async () => undefined,
    notify: () => undefined,
    openFullPanel: () => undefined,
  };
}

test("settings reset accepts the wrapped { ok, settings } response", async () => {
  const adapter = new HttpCockpitAdapter(
    hostWith({
      resetSettings: async () => ({
        ok: true,
        settings: {
          default_executor: "codex",
          language: "en",
          sidebar_title_status: false,
          session_activation_mode: "always_on",
        },
      }),
    }),
  );
  const result = await adapter.resetSettings();
  assert.equal(result.state, null);
  assert.ok(result.settings);
  assert.equal(result.settings.defaultExecutor, "codex");
  assert.equal(result.settings.language, "en");
  assert.equal(result.settings.sidebarTitleStatus, false);
  assert.equal(result.settings.sessionActivationMode, "always_on");
});

test("job details and pending actions use their REST methods", async () => {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const adapter = new HttpCockpitAdapter(
    hostWith({
      taskDetails: async (...args: unknown[]) => {
        calls.push({ name: "details", args });
        return {
          details: {
            last_message: "done",
            changed_files: [{ path: "src/a.ts" }],
          },
        };
      },
      taskActionList: async (...args: unknown[]) => {
        calls.push({ name: "action", args });
        return { ok: true };
      },
    }),
  );
  const details = await adapter.getJobDetails("job-1");
  assert.equal(details?.summary, "done");
  assert.deepEqual(details?.changed_files, ["src/a.ts"]);

  await adapter.reportPending(["p-1", "p-2"]);
  await adapter.dismissPending(["p-3"]);
  await adapter.holdPending(["p-4"]);
  assert.deepEqual(
    calls.filter((call) => call.name === "action").map((call) => call.args[0]),
    ["report-pending", "dismiss-pending", "hold-pending"],
  );
});

test("settings update tolerates a flat settings response as well", async () => {
  const adapter = new HttpCockpitAdapter(
    hostWith({
      settings: async () => ({
        default_executor: "claude",
        language: "zh",
        sidebar_title_status: true,
        session_activation_mode: "opt_in",
      }),
    }),
  );
  const result = await adapter.updateSettings({ default_executor: "claude", language: "zh" });
  assert.equal(result.state, null);
  assert.ok(result.settings);
  assert.equal(result.settings.defaultExecutor, "claude");
  assert.equal(result.settings.language, "zh");
  assert.equal(result.settings.sidebarTitleStatus, true);
  assert.equal(result.settings.sessionActivationMode, "opt_in");
});

test("openTaskNative maps raw launch_target tokens to human-readable app names in toasts", async () => {
  const notices: string[] = [];
  const responses = [
    {
      ok: true,
      launched: true,
      mode: "open",
      executor: "dsh",
      session_id: "s1",
      cwd: "/tmp/repo",
      worktree_fallback: false,
      command: "dsh --profile headless --session-id s1",
      launch_target: "deepseek_harness_app",
    },
    {
      ok: true,
      launched: true,
      mode: "open",
      executor: "claude",
      session_id: "s2",
      cwd: "/tmp/repo",
      worktree_fallback: false,
      command: "claude --resume s2",
      launch_target: "terminal",
    },
    {
      ok: true,
      launched: true,
      mode: "open",
      executor: "codex",
      session_id: "s3",
      cwd: "/tmp/repo",
      worktree_fallback: false,
      command: "codex resume s3",
      launch_target: "iterm2",
    },
  ];
  const adapter = new HttpCockpitAdapter({
    ...hostWith({
      openTaskNative: async () => responses.shift(),
    }),
    notify: (msg) => notices.push(msg),
  });
  await adapter.openTaskNative("j1", "open");
  await adapter.openTaskNative("j2", "open");
  await adapter.openTaskNative("j3", "open");
  assert.equal(notices.length, 3);
  assert.match(notices[0], /DeepSeek Harness/);
  assert.doesNotMatch(notices[0], /deepseek_harness_app/);
  assert.match(notices[1], /Terminal/);
  assert.match(notices[2], /iTerm2/);
});

test("dismissAttention routes terminal failure and completed changes_requested alerts through dismiss-attention with safe conversation scoping", async () => {
  const actionCalls: Array<{ action: string; body: Record<string, unknown> }> = [];
  const resolveCalls: unknown[] = [];
  let refreshes = 0;

  const base = emptyState();
  const makeNode = (id: string, overrides: Partial<CockpitNode>): CockpitNode => ({
    id,
    title: id,
    subtitle: "DSH",
    vendor: "dsh",
    provider: "deepseek",
    model: "deepseek-reasoner",
    orbState: "failed",
    tone: "fail",
    pill: "failed",
    col: 1,
    row: 0,
    jobId: id,
    status: "failed",
    diffStat: "",
    elapsedSec: 12,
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
      active: true,
      code: "failed",
      sourceJobId: id,
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: null,
    },
    dependsOn: [],
    createdAt: null,
    startedAt: null,
    endedAt: null,
    batchId: "",
    finishedAt: null,
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
    ...overrides,
  });

  const failedChain = makeNode("chain-root", {
    jobId: "job-interrupted-2",
    status: "interrupted",
    attention: {
      active: true,
      code: "failed",
      sourceJobId: "job-interrupted-2",
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: null,
    },
  });
  const reviewAlert = makeNode("job-review-1", {
    jobId: "job-review-1",
    status: "completed",
    tone: "warn",
    orbState: "completed",
    review: {
      status: "rejected",
      summary: "Needs error handling",
      implementer: "dsh",
      reviewer: "codex",
      crossReviewed: true,
    },
    attention: {
      active: true,
      code: "changes_requested",
      sourceJobId: "job-review-1",
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: null,
    },
  });

  let currentState: CockpitState = {
    ...base,
    session: {
      ...base.session,
      conversationId: "conv-session-1",
      scoped: true,
      unbound: false,
    },
    nodes: [failedChain, reviewAlert],
  };

  const adapter = new HttpCockpitAdapter({
    ...hostWith({
      taskAction: async (...args: unknown[]) => {
        resolveCalls.push(args);
        return { ok: true };
      },
      taskActionList: async (action: string, body: Record<string, unknown>) => {
        actionCalls.push({ action, body });
        return { ok: true };
      },
    }),
    scope: () => ({ conversationId: "conv-other-scope", scope: "session" }),
    cockpitState: () => currentState,
    refresh: async () => {
      refreshes += 1;
    },
  });

  // 1. Terminal interrupted alert in a folded chain -> sends node_id=chain-root & matching session conversation_id.
  await adapter.dismissAttention("job-interrupted-2");
  // 2. Completed + changes_requested review alert -> routes through dismiss-attention too.
  await adapter.dismissAttention("job-review-1");
  // 3. Cross-session/unmatched job id -> omits conversation_id rather than attaching another session's id.
  await adapter.dismissAttention("job-foreign-9");

  // 4. Project-scoped (non-session-scoped) state -> omits conversation_id so cross-session jobs aren't mis-tagged.
  currentState = {
    ...currentState,
    session: { ...currentState.session, scoped: false },
  };
  await adapter.dismissAttention("job-review-1");

  assert.equal(resolveCalls.length, 0, "must not use legacy /api/tasks/:id/resolve for dismissAttention");
  assert.equal(refreshes, 4);
  assert.deepEqual(actionCalls, [
    {
      action: "dismiss-attention",
      body: {
        job_id: "job-interrupted-2",
        node_id: "chain-root",
        reason: "dismissed in cockpit",
        conversation_id: "conv-session-1",
      },
    },
    {
      action: "dismiss-attention",
      body: {
        job_id: "job-review-1",
        node_id: "job-review-1",
        reason: "dismissed in cockpit",
        conversation_id: "conv-session-1",
      },
    },
    {
      action: "dismiss-attention",
      body: {
        job_id: "job-foreign-9",
        node_id: "job-foreign-9",
        reason: "dismissed in cockpit",
      },
    },
    {
      action: "dismiss-attention",
      body: {
        job_id: "job-review-1",
        node_id: "job-review-1",
        reason: "dismissed in cockpit",
      },
    },
  ]);
});
