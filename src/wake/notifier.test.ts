import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type JobSnapshot, logTail, readJobSnapshot } from "./snapshot";
import { reconcileOrphanedJob, superviseRunningJob, terminateJobProcess } from "./reconcile";
import { recordBrainIdle, recordBrainRunning } from "../cockpit/brain_state";
import { mergeConversationState } from "../shared/conversation_state";
import { closeStateDb, getJobMeta, jobIdFromDir, openStateDb, upsertJobMeta } from "../shared/state_db";
import { buildNotification, conversationIdle } from "./notification_builder";
import { runNotifierTick, startNotifier, verifyWakeDelivery } from "./tick";
import * as pending from "./pending_completions";
import * as dsh from "../jobs/dsh";
import * as wake from "../adapters/agy/wake_anchor";
import { conversationTranscriptPath } from "../adapters/agy/conversation_store";
import { resolveAgentapiInvocation, sendWake } from "../adapters/agy/agentapi";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  rmWithRetry,
  signalProcessGraceful,
  terminateProcessGroup,
} from "../shared/utils";


/// <reference lib="dom" />
function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-notify-"));
}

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

interface JobOpts {
  jobId: string;
  status?: string;
  conversation?: string | null;
  batchId?: string | null;
  exitCode?: number | null;
  title?: string | null;
  summary?: string;
  notifiedAt?: number | null;
  wakeAnchor?: Record<string, any> | null;
}

function writeJob(stateDir: string, opts: JobOpts): string {
  const jobDir = path.join(stateDir, "jobs", opts.jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const meta = {
    job_id: opts.jobId,
    status: opts.status ?? "completed",
    task_title: opts.title ?? null,
    batch_id: opts.batchId ?? null,
    exit_code: opts.exitCode ?? 0,
    origin_conversation_id:
      opts.conversation === undefined ? "6819f072-f163-4ab9-bdf7-cf18edf3ec6b" : opts.conversation,
    worktree: { branch: `brawn/${opts.jobId}` },
    notified_at: opts.notifiedAt ?? null,
    finished_at: Date.now() / 1000,
    wake_anchor: opts.wakeAnchor ?? null,
  };
  upsertJobMeta(stateDir, opts.jobId, meta);
  if (opts.summary) {
    fs.writeFileSync(path.join(jobDir, "last_message.md"), opts.summary);
  }
  return jobDir;
}

function readMeta(jobDir: string): Record<string, any> {
  const { stateDir, jobId } = jobIdFromDir(jobDir);
  return getJobMeta(stateDir, jobId) ?? {};
}

function writeConversationTranscript(
  appDataDir: string,
  conversation: string,
  userTimestamps: number[],
): string {
  const target = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const rows: Array<Record<string, any>> = [];
  for (const stamp of userTimestamps) {
    rows.push({
      step_index: rows.length,
      type: "USER_INPUT",
      created_at: stamp,
      content: "user message",
    });
  }
  fs.writeFileSync(target, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
  const old = Math.floor(Date.now() / 1000) - 120;
  fs.utimesSync(target, old, old);
  return target;
}

test("notifies a finished job once and stamps meta", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const jobDir = writeJob(stateDir, { jobId: "codex-010203-abcd", summary: "Implemented the panel." });
  const sends: Array<{ to: string; message: string }> = [];

  const first = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async (to, message) => {
      sends.push({ to, message });
      return { ok: true, detail: "" };
    },
  });
  assert.equal(first.sent.length, 1);
  assert.equal(sends.length, 1);
  assert.match(sends[0].message, /codex-010203-abcd/);
  assert.match(sends[0].message, /Implemented the panel\./);
  assert.ok(typeof readMeta(jobDir).notified_at === "number");

  const second = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async (to, message) => {
      sends.push({ to, message });
      return { ok: true, detail: "" };
    },
  });
  assert.equal(second.sent.length, 0);
  assert.equal(sends.length, 1, "a job must never be announced twice");
});

test("unchanged wake anchor keeps the normal automatic wake-up", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "6c1c2b47-1111-4222-8333-444455556666";
  writeConversationTranscript(appDataDir, conversation, [1000]);
  writeJob(stateDir, {
    jobId: "codex-anchor-same",
    conversation,
    wakeAnchor: { user_turns: 1, last_user_ts: 1000, step_count: 1, captured_at: 1000 },
  });
  const sends: string[] = [];
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async (_to, message) => {
      sends.push(message);
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 1);
  assert.equal(sends.length, 1);
  assert.equal(pending.readPendingCompletions(stateDir).length, 0);
});

test("advanced wake anchor idles, debounces, then wakes with a continuity note", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "7d2d3c58-2222-4333-9444-555566667777";
  // The user sent a second message after dispatch.
  writeConversationTranscript(appDataDir, conversation, [1000, 2000]);
  const jobDir = writeJob(stateDir, {
    jobId: "codex-anchor-moved",
    conversation,
    summary: "Implemented the parser.",
    wakeAnchor: { user_turns: 1, last_user_ts: 1000, step_count: 2, captured_at: 1000 },
  });
  let sends = 0;
  const now = 1_700_000_000;
  const started = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    now: () => now,
    idleGraceSec: 0,
    idleDebounceSec: 5,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });

  assert.equal(sends, 0, "must not inject a wake-up into the new topic immediately");
  assert.equal(started.sent.length, 0);
  assert.ok(
    started.skipped.some((item) => /quiet-idle debounce started/.test(item.reason)),
  );
  const meta = readMeta(jobDir);
  assert.equal(meta.wake_idle_since, now);
  assert.equal(meta.notified_at, null);
  assert.equal(pending.readPendingCompletions(stateDir).length, 0);

  // The quiet window elapsed with no new user turn: deliver normally.
  const delivered = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    now: () => now + 6,
    idleGraceSec: 0,
    idleDebounceSec: 5,
    deliver: async (_to, message) => {
      sends += 1;
      assert.match(message, /Implemented the parser/);
      assert.match(message, /聊过别的话题/);
      return { ok: true, detail: "" };
    },
  });
  assert.equal(sends, 1);
  assert.equal(delivered.sent.length, 1);
  assert.equal(typeof readMeta(jobDir).notified_at, "number");
});

test("dismiss_pending clears the inbox without sending a wake", async () => {
  const stateDir = tmpRoot();
  const conversation = "8e3e4d69-3333-4444-a555-666677778888";
  pending.addPendingCompletion(stateDir, {
    id: "codex-dismiss",
    job_id: "codex-dismiss",
    conversation_id: conversation,
    batch_id: null,
    task_title: "dismiss me",
    status: "completed",
    summary: "done",
    message: "[Brawn] done",
    created_at: 1000,
    wake_deferred_at: 1000,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
  });
  const dismissed = pending.confirmPendingCompletions(stateDir, {
    conversationId: conversation,
    confirmedBy: "dismissed",
    nowSec: 2000,
  });
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].confirmed_by, "dismissed");
  assert.equal(pending.listPendingCompletions(stateDir, conversation).length, 0);
  assert.equal(pending.readPendingCompletions(stateDir).length, 0);
});

test("running and origin-less jobs are never announced", async () => {
  const stateDir = tmpRoot();
  writeJob(stateDir, { jobId: "codex-010204-beef", status: "running" });
  writeJob(stateDir, { jobId: "codex-010205-cafe", conversation: null });
  const sends: string[] = [];
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir: tmpRoot(),
    deliver: async (to) => {
      sends.push(to);
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 0);
  assert.equal(sends.length, 0);
});

test("parallel jobs in one conversation collapse into a single wake-up", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const batchId = "wave-2";
  writeJob(stateDir, { jobId: "codex-010206-aaaa", batchId, title: "收敛入口" });
  writeJob(stateDir, { jobId: "claude-010207-bbbb", batchId, title: "单页驾驶舱" });
  const sends: string[] = [];
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async (_to, message) => {
      sends.push(message);
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 1);
  assert.equal(sends.length, 1);
  assert.deepEqual(result.sent[0].job_ids.sort(), ["claude-010207-bbbb", "codex-010206-aaaa"]);
  assert.match(sends[0], /2 个子任务已结束/);
});

test("does not interrupt a conversation that is still writing", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "d79b531f-be8f-47c2-a059-3f963d045bff";
  writeJob(stateDir, { jobId: "codex-010208-dddd", conversation });
  const transcript = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "{}\n");

  let sends = 0;
  const busy = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    idleGraceSec: 600,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(busy.sent.length, 0);
  assert.equal(sends, 0);

  const idle = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    idleGraceSec: 0,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(idle.sent.length, 1);
  assert.equal(sends, 1);
});

test("a Stop hook verdict overrides transcript quiet-time guessing", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "0a1b2c3d-1111-4222-8333-444455556666";
  writeJob(stateDir, { jobId: "codex-010210-idle", conversation });
  const transcript = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  // Freshly written transcript: a read-time heuristic would call this busy.
  fs.writeFileSync(transcript, "{}\n");

  mergeConversationState(conversation, stateDir, {
    conversation_id: conversation,
    fully_idle: true,
    at: Date.now() / 1000,
  });

  let sends = 0;
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    idleGraceSec: 600,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 1);
  assert.equal(sends, 1);
});

test("a Stop hook saying still-busy suppresses the wake-up", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "0a1b2c3d-2222-4222-8333-444455556666";
  writeJob(stateDir, { jobId: "codex-010211-busy", conversation });
  const transcript = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "{}\n");
  fs.utimesSync(transcript, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));

  mergeConversationState(conversation, stateDir, {
    conversation_id: conversation,
    fully_idle: false,
    at: Date.now() / 1000,
  });

  let sends = 0;
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    idleGraceSec: 8,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 0);
  assert.equal(sends, 0);
});

test("a bare job id in the transcript is not treated as an acknowledgement", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "abf1e048-edf9-4d41-b69a-2f0567078944";
  const jobDir = writeJob(stateDir, { jobId: "codex-010209-eeee", conversation });
  const transcript = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  // This is what dispatch_task itself returns, long before the job finishes.
  fs.writeFileSync(transcript, `{"content":"dispatched codex-010209-eeee","status":"running"}\n`);

  let sends = 0;
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    idleGraceSec: 0,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 1);
  assert.equal(sends, 1);
  assert.ok(typeof readMeta(jobDir).notified_at === "number");
});

test("skips jobs whose wake-up line is already in the transcript", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "abf1e048-edf9-4d41-b69a-2f0567078944";
  const jobDir = writeJob(stateDir, { jobId: "codex-010209-eeee", conversation });
  const transcript = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(
    transcript,
    `{"content":"[Brawn] codex-010209-eeee 已完成（codex-010209-eeee，exit 0）"}\n`,
  );

  let sends = 0;
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(result.sent.length, 0);
  assert.equal(sends, 0);
  assert.ok(typeof readMeta(jobDir).notified_at === "number");
});

test("a delivery failure leaves the job pending for the next tick", async () => {
  const stateDir = tmpRoot();
  const jobDir = writeJob(stateDir, { jobId: "codex-010210-ffff" });
  const failed = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir: tmpRoot(),
    deliver: async () => ({ ok: false, detail: "hub down" }),
  });
  assert.equal(failed.sent.length, 0);
  assert.equal(readMeta(jobDir).notified_at, null);

  const retried = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir: tmpRoot(),
    now: () => Date.now() / 1000 + 60,
    deliver: async () => ({ ok: true, detail: "" }),
  });
  assert.equal(retried.sent.length, 1);
});

test("notification stays compact so the wake-up is cheap", () => {
  const jobs: JobSnapshot[] = [
    {
      job_id: "codex-010211-0001",
      status: "failed",
      task_title: "一个很长的任务标题".repeat(20),
      exit_code: 2,
      summary: "x".repeat(5000),
      worktree_branch: "brawn/codex-010211-0001",
      batch_id: "b",
      origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
      notified_at: null,
    },
  ];
  const message = buildNotification(jobs, { maxChars: 1200 });
  assert.ok(message.length <= 1200, `message was ${message.length} chars`);
  assert.match(message, /失败/);
});

test("logTail keeps only the last meaningful lines", () => {
  const tail = logTail("a\n\n b \n\nc\n");
  assert.equal(tail, "a\nb\nc");
});

test("recovers a job orphaned by a server restart", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const jobDir = path.join(stateDir, "jobs", "codex-010212-9999");
  fs.mkdirSync(jobDir, { recursive: true });
  upsertJobMeta(stateDir, "codex-010212-9999", {
    job_id: "codex-010212-9999",
    status: "running",
    pid: 999999,
    created_at: Date.now() / 1000 - 600,
    origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
  });
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async () => ({ ok: true, detail: "" }),
  });
  const recovered = readMeta(jobDir);
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.timeout_reason, "worker_exited");
  assert.equal(recovered.failure_reason, "Interrupted by host restart or process exit");
  assert.equal(result.sent.length, 1, "an interrupted orphan must still wake the conversation");
});

test("leaves a healthy running job alone", async () => {
  const stateDir = tmpRoot();
  const jobDir = path.join(stateDir, "jobs", "codex-010213-8888");
  fs.mkdirSync(jobDir, { recursive: true });
  upsertJobMeta(stateDir, "codex-010213-8888", {
    job_id: "codex-010213-8888",
    status: "running",
    pid: process.pid,
    created_at: Date.now() / 1000 - 600,
    origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
  });
  const result = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir: tmpRoot(),
    deliver: async () => ({ ok: true, detail: "" }),
  });
  assert.equal(readMeta(jobDir).status, "running");
  assert.equal(result.sent.length, 0);
});

test("an orphaned job whose log completed is reported as completed", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const jobDir = path.join(stateDir, "jobs", "codex-010214-7777");
  fs.mkdirSync(jobDir, { recursive: true });
  upsertJobMeta(stateDir, "codex-010214-7777", {
    job_id: "codex-010214-7777",
    status: "running",
    pid: 999999,
    executor: "codex",
    created_at: Date.now() / 1000 - 600,
    origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
  });
  fs.writeFileSync(
    path.join(jobDir, "stdout.log"),
    [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}',
      '{"type":"turn.completed","usage":{}}',
    ].join("\n"),
  );
  // A server restart is observed long after the worker wrote its last event;
  // the reconciliation intentionally waits for the log to settle first.
  const settledAt = Date.now() / 1000 - 60;
  fs.utimesSync(path.join(jobDir, "stdout.log"), settledAt, settledAt);
  const messages: string[] = [];
  await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async (_to, message) => {
      messages.push(message);
      return { ok: true, detail: "" };
    },
  });
  assert.equal(readMeta(jobDir).status, "completed");
  assert.equal(readMeta(jobDir).exit_code, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /完成/);
});

test("an orphaned dsh job is recovered from final or turn_end", async () => {
  for (const [jobId, terminal] of [
    [
      "dsh-010214-d001",
      '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"DSH done."}',
    ],
    [
      "dsh-010214-d002",
      '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}',
    ],
  ] as const) {
    const stateDir = tmpRoot();
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      status: "running",
      pid: 999999,
      executor: "dsh",
      created_at: Date.now() / 1000 - 600,
      origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
    });
    fs.writeFileSync(
      path.join(jobDir, "stdout.log"),
      [
        '{"type":"session","sessionId":"s","cwd":"/tmp"}',
        '{"type":"status","phase":"turn_start","turn":1}',
        terminal,
      ].join("\n"),
    );
    const settledAt = Date.now() / 1000 - 60;
    fs.utimesSync(path.join(jobDir, "stdout.log"), settledAt, settledAt);
    await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
      stateDir,
      appDataDir: tmpRoot(),
      deliver: async () => ({ ok: true, detail: "" }),
    });
    assert.equal(readMeta(jobDir).status, "completed");
    assert.equal(readMeta(jobDir).exit_code, 0);
  }
});

test("a mid-turn kill is never mistaken for a completed run", async () => {
  const stateDir = tmpRoot();
  const jobDir = path.join(stateDir, "jobs", "codex-010215-6666");
  fs.mkdirSync(jobDir, { recursive: true });
  upsertJobMeta(stateDir, "codex-010215-6666", {
    job_id: "codex-010215-6666",
    status: "running",
    pid: 999999,
    executor: "codex",
    created_at: Date.now() / 1000 - 600,
    origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
  });
  fs.writeFileSync(
    path.join(jobDir, "stdout.log"),
    [
      '{"type":"turn.completed","usage":{}}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"type":"command_execution","exit_code":0}}',
    ].join("\n"),
  );
  const settledAt = Date.now() / 1000 - 60;
  fs.utimesSync(path.join(jobDir, "stdout.log"), settledAt, settledAt);
  await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir: tmpRoot(),
    deliver: async () => ({ ok: true, detail: "" }),
  });
  assert.equal(readMeta(jobDir).status, "interrupted");
});

test("staggered completions coalesce while siblings run, then wake immediately when solo", async () => {
  const stateDir = tmpRoot();
  const conversation = "6819f072-f163-4ab9-bdf7-cf18edf3ec6b";
  const appDataDir = tmpRoot();
  writeJob(stateDir, { jobId: "codex-010216-aaaa", conversation });
  let sends = 0;
  await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(sends, 1);

  // While another sibling in the same conversation is still running, coalesce.
  const later = writeJob(stateDir, { jobId: "claude-010217-bbbb", conversation });
  const runningDir = writeJob(stateDir, {
    jobId: "codex-010218-cccc",
    status: "running",
    conversation,
  });
  const runningMeta = readMeta(runningDir);
  runningMeta.pid = process.pid;
  // Even a long-running sibling older than batchSettleMaxSec (900s) is still
  // active and must NOT disable coalescing.
  runningMeta.created_at = Date.now() / 1000 - 1_200;
  upsertJobMeta(stateDir, "codex-010218-cccc", runningMeta);

  const coalesced = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    wakeCoalesceSec: 45,
    batchSettleMaxSec: 900,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(sends, 1, "active sibling (even >900s old) -> hold inside coalesce window");
  assert.equal(readMeta(later).notified_at, null);
  assert.ok(coalesced.skipped.some((item) => item.reason.includes("coalescing")));

  // Once the running sibling finishes, NO active siblings remain: wake both
  // immediately without sitting through the remaining 45s coalesce window.
  runningMeta.status = "completed";
  runningMeta.exit_code = 0;
  upsertJobMeta(stateDir, "codex-010218-cccc", runningMeta);
  const flushed = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    wakeCoalesceSec: 45,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(sends, 2, "no active sibling left -> deliver immediately");
  assert.equal(flushed.sent.length, 1);
  assert.deepEqual(
    flushed.sent[0].job_ids.sort(),
    ["claude-010217-bbbb", "codex-010218-cccc"],
  );
  assert.equal(typeof readMeta(later).notified_at, "number");
});

test("queued or pending siblings do not hold completed wakes in the coalesce window", async () => {
  const stateDir = tmpRoot();
  const conversation = "7920a183-a274-4bc0-cef8-df29f0a4fd7c";
  const appDataDir = tmpRoot();
  writeJob(stateDir, { jobId: "codex-020101-aaaa", conversation });
  let sends = 0;
  await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(sends, 1);

  const doneDir = writeJob(stateDir, { jobId: "claude-020102-bbbb", conversation });
  for (const [id, status] of [
    ["codex-020103-queued", "queued"],
    ["codex-020104-pending", "pending"],
  ] as const) {
    const dir = writeJob(stateDir, { jobId: id, status, conversation });
    const meta = readMeta(dir);
    meta.pid = process.pid;
    meta.created_at = Date.now() / 1000;
    upsertJobMeta(stateDir, id, meta);
  }

  const res = await runNotifierTick({
    verifyDelivery: false,
    resolveTarget: testTarget,
    stateDir,
    appDataDir,
    wakeCoalesceSec: 45,
    deliver: async () => {
      sends += 1;
      return { ok: true, detail: "" };
    },
  });
  assert.equal(sends, 2, "unstarted queued/pending siblings must not trigger wake coalescing");
  assert.equal(res.sent.length, 1);
  assert.deepEqual(res.sent[0].job_ids, ["claude-020102-bbbb"]);
  assert.equal(typeof readMeta(doneDir).notified_at, "number");
});

test("conversationIdle preserves transcript fallback for hook-idle and rejects future-dated timestamps", () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  const conversation = "11223344-5555-4666-8777-888899990000";
  const nowSec = 1_700_005_000;
  const transcript = conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "{}\n", "utf8");
  // Fresh transcript activity (1s ago < 8s grace).
  fs.utimesSync(transcript, nowSec - 1, nowSec - 1);

  // 1) hook state reporting `idle` without a Stop hook must NOT override fresh transcript activity.
  recordBrainIdle(stateDir, conversation, nowSec - 5);
  assert.equal(
    conversationIdle(conversation, transcript, nowSec, { stateDir, graceSec: 8 }),
    false,
    "hook-idle must not bypass fresh transcript activity",
  );

  // Once the transcript settles past grace, fallback allows idle.
  fs.utimesSync(transcript, nowSec - 12, nowSec - 12);
  assert.equal(
    conversationIdle(conversation, transcript, nowSec, { stateDir, graceSec: 8 }),
    true,
  );

  // 2) Future-dated hook or Stop timestamps (age < 0) are rejected and fall back to transcript.
  fs.utimesSync(transcript, nowSec - 1, nowSec - 1);
  mergeConversationState(conversation, stateDir, {
    conversation_id: conversation,
    fully_idle: true,
    at: nowSec + 30,
  });
  assert.equal(
    conversationIdle(conversation, transcript, nowSec, { stateDir, graceSec: 8 }),
    false,
    "future-dated Stop stamp must be rejected",
  );

  // Future-dated running hook must not falsely suppress an otherwise quiet transcript when Stop is absent.
  openStateDb(stateDir)
    ?.prepare("DELETE FROM conversation_states WHERE conversation_id = ?")
    .run(conversation);
  fs.utimesSync(transcript, nowSec - 20, nowSec - 20);
  recordBrainRunning(stateDir, conversation, nowSec + 30);
  assert.equal(
    conversationIdle(conversation, transcript, nowSec, { stateDir, graceSec: 8 }),
    true,
    "future-dated hook stamp (age < 0) must be ignored in favor of transcript fallback",
  );
});

test("verifyWakeDelivery uses progressive 50->100->250ms polling and settles fast wakes under 200ms", async () => {
  const baseline = {
    conversationId: "conv-verify-backoff",
    db: {
      path: "",
      state: "absent" as const,
      reader: null,
      available: false,
      stepCount: 0,
      maxStepIndex: -1,
      activityAt: 0,
      error: null,
    },
    transcript: { path: "", available: false, size: 0, mtime: 0 },
    authoritative: false,
  };

  // Deterministic progressive backoff schedule verification (50 -> 100 -> 250 -> 250)
  const sleepCalls: number[] = [];
  let markerChecks = 0;
  const scheduled = await verifyWakeDelivery({
    conversationId: baseline.conversationId,
    wakeToken: "brw-backoff",
    baseline,
    hostDataDir: tmpRoot(),
    timeoutMs: 9_000,
    readStepHead: () => baseline,
    readMarker: () => {
      markerChecks += 1;
      return markerChecks >= 5;
    },
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });
  assert.equal(scheduled.verified, true);
  assert.deepEqual(sleepCalls, [50, 100, 250, 250]);

  // Real-clock fast wake settles in <200ms instead of waiting a flat 250ms poll.
  let seen = false;
  setTimeout(() => {
    seen = true;
  }, 30);
  const fast = await verifyWakeDelivery({
    conversationId: baseline.conversationId,
    wakeToken: "brw-fast",
    baseline,
    hostDataDir: tmpRoot(),
    timeoutMs: 2_000,
    readStepHead: () => baseline,
    readMarker: () => seen,
  });
  assert.equal(fast.verified, true);
  assert.equal(fast.reason, "marker_observed");
  assert.ok(
    fast.waited_ms < 200,
    `expected fast wake verification under 200ms, got ${fast.waited_ms}ms`,
  );
});

test("a restarted server keeps a detached running job supervised", async () => {
  const { spawn } = await import("node:child_process");
  const stateDir = tmpRoot();
  const conversation = "6819f072-f163-4ab9-bdf7-cf18edf3ec6b";
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  try {
    const jobDir = writeJob(stateDir, {
      jobId: "codex-010218-cccc",
      status: "running",
      conversation,
    });
    const meta = readMeta(jobDir);
    const nowSec = Date.now() / 1000;
    upsertJobMeta(stateDir, "codex-010218-cccc", {
      ...meta,
      pid: child.pid,
      created_at: nowSec - 120,
      finished_at: null,
      heartbeat_at: "2026-01-01T00:00:00Z",
      idle_timeout_sec: 1080,
      timeout_sec: 14400,
      status: "running",
    });
    fs.writeFileSync(path.join(jobDir, "stdout.log"), "working\n");

    assert.equal(superviseRunningJob(jobDir, nowSec), "ok");
    const refreshed = readMeta(jobDir);
    assert.notEqual(refreshed.heartbeat_at, "2026-01-01T00:00:00Z");
    assert.equal(refreshed.status, "running");

    // Now make the output look stale enough to trip the idle budget.
    const old = nowSec - 5000;
    fs.utimesSync(path.join(jobDir, "stdout.log"), new Date(old * 1000), new Date(old * 1000));
    const phase1 = superviseRunningJob(jobDir, nowSec);
    assert.ok(phase1 === "terminating" || phase1 === "timed_out");
    if (phase1 === "terminating") {
      const mid = readMeta(jobDir);
      assert.equal(mid.status, "running");
      assert.equal(mid.terminating_at, nowSec);
      assert.equal(mid.terminating_reason, "idle");
      // Second tick after grace window finalizes timed_out.
      assert.equal(superviseRunningJob(jobDir, nowSec + 10), "timed_out");
    }
    const timedOut = readMeta(jobDir);
    assert.equal(timedOut.status, "timed_out");
    assert.equal(timedOut.timeout_reason, "idle");
  } finally {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

test("termination verifies Windows taskkill liveness and falls back to SIGKILL", () => {
  let alive = true;
  const signals: string[] = [];
  const ok = terminateJobProcess(4242, {
    platform: "win32",
    taskkill: () => true,
    isAlive: () => alive,
    kill: (target, signal) => {
      signals.push(`${target}:${signal}`);
      alive = false;
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(signals, ["4242:SIGKILL"]);

  const alreadyGone = terminateJobProcess(4243, {
    platform: "win32",
    taskkill: () => true,
    isAlive: () => false,
    kill: () => {
      throw new Error("must not kill a dead process");
    },
  });
  assert.equal(alreadyGone, true);
});

test("termination reports failure when Windows fallback cannot kill", () => {
  const signals: string[] = [];
  const ok = terminateJobProcess(4343, {
    platform: "win32",
    taskkill: () => false,
    isAlive: () => true,
    kill: (target, signal) => {
      signals.push(`${target}:${signal}`);
    },
  });
  assert.equal(ok, false);
  assert.deepEqual(signals, ["4343:SIGKILL"]);
});

test("termination sends SIGKILL when POSIX SIGTERM does not finish the process", () => {
  let alive = true;
  const signals: string[] = [];
  const ok = terminateJobProcess(4444, {
    platform: "darwin",
    isAlive: () => alive,
    kill: (target, signal) => {
      signals.push(`${target}:${signal}`);
      if (signal === "SIGKILL") alive = false;
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(signals, ["-4444:SIGTERM", "-4444:SIGKILL"]);
});

test("termination falls back to the pid when the POSIX process group is unavailable", () => {
  let alive = true;
  const signals: string[] = [];
  const ok = terminateJobProcess(4545, {
    platform: "linux",
    isAlive: () => alive,
    kill: (target, signal) => {
      signals.push(`${target}:${signal}`);
      if (target < 0) throw new Error("no process group");
      if (signal === "SIGTERM") alive = false;
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(signals, ["-4545:SIGTERM", "4545:SIGTERM"]);

  const stuck = terminateJobProcess(4546, {
    platform: "linux",
    isAlive: () => true,
    kill: (_target, signal) => {
      if (signal === "SIGKILL") throw new Error("kill denied");
    },
  });
  assert.equal(stuck, false);
});

test("buildNotification includes concise failure-closure reminder for failed and changes_requested tasks only", () => {
  const baseJob = {
    job_id: "dsh-010219-1111",
    task_title: "Fix bug",
    exit_code: 0,
    summary: "Done.",
    worktree_branch: null,
    batch_id: null,
    origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
    notified_at: null,
  };

  const completedMsg = buildNotification(
    [{ ...baseJob, status: "completed" }],
    { wakeToken: "brw-1234" },
  );
  assert.doesNotMatch(completedMsg, /cancel_task/);
  assert.doesNotMatch(completedMsg, /exit 0/);
  assert.doesNotMatch(completedMsg, /worktree:/);
  assert.match(completedMsg, /^\[Brawn\]\s+\S/);
  assert.match(completedMsg, /\[wake:brw-1234\]/);
  assert.match(completedMsg, /dsh-010219-1111/);
  assert.match(completedMsg, /Done\./);

  const worktreeMsg = buildNotification([
    { ...baseJob, status: "completed", worktree_branch: "brawn/dsh-010219-1111" },
  ]);
  assert.match(worktreeMsg, /^worktree: brawn\/dsh-010219-1111$/m);

  const canceledMsg = buildNotification([
    { ...baseJob, status: "canceled" },
  ]);
  assert.doesNotMatch(canceledMsg, /cancel_task/);

  const failedMsg = buildNotification([
    { ...baseJob, status: "failed", exit_code: 1, summary: "Tests failed" },
  ]);
  assert.match(failedMsg, /exit 1/);
  assert.match(failedMsg, /失败闭环：/);
  assert.match(failedMsg, /主脑自主决策/);
  assert.match(failedMsg, /产品\/人工决策/);
  assert.match(failedMsg, /resume_task/);
  assert.match(failedMsg, /supersedes/);
  assert.match(failedMsg, /cancel_task/);

  const reviewMsg = buildNotification([
    {
      ...baseJob,
      status: "completed",
      review_status: "changes_requested",
      summary: "Reviewer requested changes",
    },
  ]);
  assert.match(reviewMsg, /resume_task/);
  assert.match(reviewMsg, /cancel_task/);

  const stateDir = tmpRoot();
  const jobDir = path.join(stateDir, "jobs", "dsh-010219-2222");
  fs.mkdirSync(jobDir, { recursive: true });
  upsertJobMeta(stateDir, "dsh-010219-2222", {
    job_id: "dsh-010219-2222",
    status: "completed",
    exit_code: 0,
    verification: { review: { status: "changes_requested" } },
  });
  const snap = readJobSnapshot(jobDir);
  assert.equal(snap?.review_status, "changes_requested");
  assert.match(buildNotification([snap!]), /cancel_task/);

  const longFailedMsg = buildNotification(
    [
      {
        ...baseJob,
        task_title: `Very long task title ${"A".repeat(120)}`,
        status: "failed",
        exit_code: 1,
        summary: `Detailed failure log ${"B".repeat(900)}`,
      },
    ],
    { maxChars: 400 },
  );
  assert.ok(longFailedMsg.length <= 400, `expected <= 400 chars, got ${longFailedMsg.length}`);
  assert.match(longFailedMsg, /^\[Brawn\]\s+\S/);
  assert.match(longFailedMsg, /失败闭环：/);
  assert.match(longFailedMsg, /产品\/人工决策/);
  assert.match(longFailedMsg, /cancel_task/);
});

test("readJobSnapshot and buildNotification include compact inline verification digest when stats exist", () => {
  const stateDir = tmpRoot();
  const jobDir = path.join(stateDir, "jobs", "dsh-010220-verify");
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  fs.writeFileSync(
    stdoutPath,
    [
      JSON.stringify({ type: "tool_call", callId: "c1", tool: "bash", input: { command: "rg missing src/" } }),
      JSON.stringify({ type: "tool_result", callId: "c1", status: "completed", result: "[exit code: 1]\n" }),
      JSON.stringify({ type: "tool_call", callId: "c2", tool: "bash", input: { command: "npx vitest run" } }),
      JSON.stringify({ type: "tool_result", callId: "c2", status: "completed", result: "12 passed\n" }),
      JSON.stringify({ type: "tool_call", callId: "c3", tool: "bash", input: { command: "npm run typecheck" } }),
      JSON.stringify({ type: "tool_result", callId: "c3", status: "completed", result: "ok\n" }),
    ].join("\n"),
    "utf8",
  );
  upsertJobMeta(stateDir, "dsh-010220-verify", {
    job_id: "dsh-010220-verify",
    task_title: "Rate limiter",
    status: "completed",
    exit_code: 0,
    stdout_path: stdoutPath,
    allowed_paths: ["packages/rate-limiter/**"],
    final_diff_summary: {
      is_git_repo: true,
      changed_files: [
        "packages/rate-limiter/src/index.mjs",
        "packages/rate-limiter/test/index.test.mjs",
      ],
      changed_files_total: 2,
      insertions: 180,
      deletions: 5,
      diff_stat: " 2 files changed, 180 insertions(+), 5 deletions(-)",
    },
  });

  const snap = readJobSnapshot(jobDir);
  assert.ok(snap);
  assert.deepEqual(snap.verification_digest, {
    risk_level: "low",
    files_changed: 2,
    insertions: 180,
    deletions: 5,
    commands_passed: 2,
    commands_failed: 0,
    outside_allowed_paths: 0,
  });

  const msg = buildNotification([{ ...snap, summary: "Added rate limiter." }]);
  assert.match(
    msg,
    /^verify: risk=low \| files=2 \(\+180\/-5\) \| cmds=2 pass, 0 fail \| scope=ok \| fast_path=ok$/m,
  );

  // Medium-risk verified receipts surface scope=ok, compact reasons, and fast_path=ok;
  // unverified medium receipts (0 passed commands) omit fast_path=ok;
  // high-risk receipts surface outside_scope and reasons without fast_path=ok.
  const multiMsg = buildNotification([
    { ...snap, summary: "Done A." },
    {
      ...snap,
      job_id: "dsh-010220-med-ok",
      task_title: "Exported API",
      summary: "Done M1.",
      verification_digest: {
        risk_level: "medium",
        files_changed: 3,
        insertions: 120,
        deletions: 10,
        commands_passed: 2,
        commands_failed: 0,
        outside_allowed_paths: 0,
        risk_reasons: ["exported_api_changed"],
      },
    },
    {
      ...snap,
      job_id: "dsh-010220-med-unv",
      task_title: "Unverified",
      summary: "Done M2.",
      verification_digest: {
        risk_level: "medium",
        files_changed: 1,
        insertions: 12,
        deletions: 2,
        commands_passed: 0,
        commands_failed: 0,
        outside_allowed_paths: 0,
        risk_reasons: ["unverified_source_changes"],
      },
    },
    {
      ...snap,
      job_id: "dsh-010220-high",
      task_title: "Billing",
      summary: "Done B.",
      verification_digest: {
        risk_level: "high",
        files_changed: 1,
        insertions: 25,
        deletions: 3,
        commands_passed: 1,
        commands_failed: 0,
        outside_allowed_paths: 1,
        risk_reasons: ["outside_allowed_paths", "core_sensitive_file"],
      },
    },
  ]);
  assert.match(
    multiMsg,
    /^verify \(dsh-010220-verify\): risk=low \| files=2 \(\+180\/-5\) \| cmds=2 pass, 0 fail \| scope=ok \| fast_path=ok$/m,
  );
  assert.match(
    multiMsg,
    /^verify \(dsh-010220-med-ok\): risk=medium \| files=3 \(\+120\/-10\) \| cmds=2 pass, 0 fail \| scope=ok \| reasons=exported_api_changed \| fast_path=ok$/m,
  );
  assert.match(
    multiMsg,
    /^verify \(dsh-010220-med-unv\): risk=medium \| files=1 \(\+12\/-2\) \| cmds=0 pass, 0 fail \| scope=ok \| reasons=unverified_source_changes$/m,
  );
  assert.match(
    multiMsg,
    /^verify \(dsh-010220-high\): risk=high \| files=1 \(\+25\/-3\) \| cmds=1 pass, 0 fail \| outside_scope=1 \| reasons=outside_allowed_paths,core_sensitive_file$/m,
  );

  // Bounded by maxChars even with digest lines.
  const bounded = buildNotification([{ ...snap, summary: "X".repeat(600) }], { maxChars: 140 });
  assert.ok(bounded.length <= 140);
  assert.match(bounded, /verify: risk=low/);
});

test("worktree snapshot emits accurate files=N (+X/-Y) when materialized and never fast-paths missing or zero-file worktree diffs", () => {
  const stateDir = tmpRoot();
  try {
    // 1. Materialized worktree diff & receipt -> accurate counts + fast_path=ok.
    const goodDir = path.join(stateDir, "jobs", "dsh-wt-materialized");
    fs.mkdirSync(goodDir, { recursive: true });
    upsertJobMeta(stateDir, "dsh-wt-materialized", {
      job_id: "dsh-wt-materialized",
      task_title: "Worktree feature",
      status: "completed",
      exit_code: 0,
      worktree: { branch: "brawn/dsh-wt-materialized" },
      final_diff_summary: {
        is_git_repo: true,
        changed_files: ["src/a.ts", "src/a.test.ts"],
        changed_files_total: 2,
        insertions: 45,
        deletions: 7,
        diff_stat: " 2 files changed, 45 insertions(+), 7 deletions(-)",
        outside_allowed_paths: [],
      },
      verification: {
        diff_scope: {
          files_changed: 2,
          insertions: 45,
          deletions: 7,
          outside_allowed_paths: [],
        },
        receipt: {
          commands_passed: 2,
          commands_failed: 0,
          source_files_changed: 1,
          test_files_changed: 1,
          exported_api_changed: false,
          test_assertions_removed: false,
          outside_allowed_paths: 0,
          risk_level: "low",
          risk_reasons: [],
        },
      },
    });
    const goodSnap = readJobSnapshot(goodDir);
    assert.ok(goodSnap);
    const goodMsg = buildNotification([{ ...goodSnap, summary: "Done." }]);
    assert.match(
      goodMsg,
      /^verify: risk=low \| files=2 \(\+45\/-7\) \| cmds=2 pass, 0 fail \| scope=ok \| fast_path=ok$/m,
    );

    // 2. Worktree missing final_diff_summary (commands only) -> NEVER risk=low | files=0 | fast_path=ok.
    const missingDir = path.join(stateDir, "jobs", "dsh-wt-missing-diff");
    fs.mkdirSync(missingDir, { recursive: true });
    const missingStdout = path.join(missingDir, "stdout.log");
    fs.writeFileSync(
      missingStdout,
      [
        JSON.stringify({ type: "tool_call", callId: "c1", tool: "bash", input: { command: "npx vitest run" } }),
        JSON.stringify({ type: "tool_result", callId: "c1", status: "completed", result: "5 passed\n" }),
      ].join("\n"),
      "utf8",
    );
    upsertJobMeta(stateDir, "dsh-wt-missing-diff", {
      job_id: "dsh-wt-missing-diff",
      task_title: "Missing diff",
      status: "completed",
      exit_code: 0,
      stdout_path: missingStdout,
      worktree: { branch: "brawn/dsh-wt-missing-diff" },
    });
    const missingSnap = readJobSnapshot(missingDir);
    assert.ok(missingSnap?.verification_digest);
    assert.equal(missingSnap.verification_digest.fast_path_eligible, false);
    assert.equal(missingSnap.verification_digest.risk_level, "medium");
    const missingMsg = buildNotification([{ ...missingSnap, summary: "Done." }]);
    assert.doesNotMatch(missingMsg, /fast_path=ok/);
    assert.doesNotMatch(missingMsg, /risk=low/);
    assert.match(missingMsg, /reasons=missing_diff_summary/);

    // 3. Worktree with explicit 0 changed files also omits fast_path=ok.
    const zeroDir = path.join(stateDir, "jobs", "dsh-wt-zero-files");
    fs.mkdirSync(zeroDir, { recursive: true });
    upsertJobMeta(stateDir, "dsh-wt-zero-files", {
      job_id: "dsh-wt-zero-files",
      status: "completed",
      exit_code: 0,
      stdout_path: missingStdout,
      worktree: { branch: "brawn/dsh-wt-zero-files" },
      final_diff_summary: {
        is_git_repo: true,
        changed_files: [],
        changed_files_total: 0,
        insertions: 0,
        deletions: 0,
        diff_stat: "",
      },
    });
    const zeroSnap = readJobSnapshot(zeroDir);
    assert.ok(zeroSnap?.verification_digest);
    assert.equal(zeroSnap.verification_digest.fast_path_eligible, false);
    const zeroMsg = buildNotification([{ ...zeroSnap, summary: "No edits." }]);
    assert.doesNotMatch(zeroMsg, /fast_path=ok/);
  } finally {
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
  }
});

test("resolveAgentapiInvocation unwraps Windows agentapi.bat to language_server.exe without cmd.exe", () => {
  const home = "C:\\Users\\alice";
  const batPath = `${home}\\.gemini\\antigravity\\bin\\agentapi.bat`;
  const lsExe = `${home}\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe`;
  const env = {
    USERPROFILE: home,
    LOCALAPPDATA: `${home}\\AppData\\Local`,
    ProgramFiles: "C:\\Program Files",
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
  };
  const multiLineMsg = '[Brawn] 「修复 Windows 唤醒」完成\nline 2 with "quotes" & | %PATH%';
  const args = ["send-message", "conv-1", multiLineMsg];

  const unwrapped = resolveAgentapiInvocation(args, {
    platform: "win32",
    env,
    existsSync: (target) => target === batPath || target === lsExe,
    readFileSync: (target) => {
      assert.equal(target, batPath);
      return `@echo off\r\n"${lsExe}" agentapi %*\r\n`;
    },
  });
  assert.deepEqual(unwrapped, {
    command: lsExe,
    args: ["agentapi", ...args],
    shell: false,
    windowsVerbatimArguments: false,
  });

  // Unquoted language_server.exe in agentapi.cmd also unwraps directly.
  const cmdPath = `${home}\\.gemini\\antigravity\\bin\\agentapi.cmd`;
  const unquotedLs = "C:\\antigravity\\resources\\bin\\language_server.exe";
  const unwrappedCmd = resolveAgentapiInvocation(args, {
    platform: "win32",
    env,
    existsSync: (target) => target === cmdPath || target === unquotedLs,
    readFileSync: () => `@echo off\n${unquotedLs} agentapi %*\n`,
  });
  assert.deepEqual(unwrappedCmd, {
    command: unquotedLs,
    args: ["agentapi", ...args],
    shell: false,
    windowsVerbatimArguments: false,
  });

  // Unwrappable batch wrapper falls back to resolveSpawnCommand (cmd.exe).
  const fallback = resolveAgentapiInvocation(
    ["send-message", "conv-1", "single-line"],
    {
      platform: "win32",
      env: { ...env, ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      existsSync: (target) => target === batPath,
      readFileSync: () => "@echo off\r\necho custom wrapper %*\r\n",
    },
  );
  assert.equal(fallback.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(fallback.shell, false);
  assert.equal(fallback.windowsVerbatimArguments, true);
  assert.deepEqual(fallback.args.slice(0, 3), ["/d", "/s", "/c"]);
});

test("resolveAgentapiInvocation probes Windows install dirs, PATH, and preserves POSIX behavior", () => {
  const home = "C:\\Users\\alice";
  const localLs = `${home}\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe`;
  const pfLs = "C:\\Program Files\\antigravity\\resources\\bin\\language_server.exe";
  const pathExe = "C:\\Tools\\agentapi.exe";
  const baseEnv = {
    USERPROFILE: home,
    LOCALAPPDATA: `${home}\\AppData\\Local`,
    ProgramFiles: "C:\\Program Files",
    PATH: "C:\\Tools",
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
  };
  const args = ["send-message", "conv-2", "hi"];

  assert.deepEqual(
    resolveAgentapiInvocation(args, {
      platform: "win32",
      env: baseEnv,
      existsSync: (target) => target === localLs,
    }),
    {
      command: localLs,
      args: ["agentapi", ...args],
      shell: false,
      windowsVerbatimArguments: false,
    },
  );

  assert.deepEqual(
    resolveAgentapiInvocation(args, {
      platform: "win32",
      env: baseEnv,
      existsSync: (target) => target === pfLs,
    }),
    {
      command: pfLs,
      args: ["agentapi", ...args],
      shell: false,
      windowsVerbatimArguments: false,
    },
  );

  assert.deepEqual(
    resolveAgentapiInvocation(args, {
      platform: "win32",
      env: baseEnv,
      existsSync: (target) => target === pathExe,
    }),
    {
      command: pathExe,
      args,
      shell: false,
      windowsVerbatimArguments: false,
    },
  );

  // POSIX checks ~/.gemini/antigravity/bin/agentapi then falls back to bare "agentapi".
  const posixBin = "/home/alice/.gemini/antigravity/bin/agentapi";
  assert.deepEqual(
    resolveAgentapiInvocation(args, {
      platform: "linux",
      homeDir: "/home/alice",
      existsSync: (target) => target === posixBin,
    }),
    { command: posixBin, args, shell: false },
  );
  assert.deepEqual(
    resolveAgentapiInvocation(args, {
      platform: "darwin",
      homeDir: "/home/alice",
      existsSync: () => false,
    }),
    { command: "agentapi", args, shell: false },
  );
});

test("sendWake passes windowsHide: true and unwrapped language_server.exe on win32", async () => {
  const home = "C:\\Users\\alice";
  const batPath = `${home}\\.gemini\\antigravity\\bin\\agentapi.bat`;
  const lsExe = `${home}\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe`;
  const captured: Array<{ command: string; args: readonly string[]; options: Record<string, any> }> = [];
  const fake = new EventEmitter() as Record<string, any>;
  fake.stdout = new EventEmitter();
  fake.stderr = new EventEmitter();
  fake.kill = () => undefined;

  const result = await sendWake("conv-win", "line1\nline2 & 中文", {
    platform: "win32",
    homeDir: home,
    env: { USERPROFILE: home, LOCALAPPDATA: `${home}\\AppData\\Local` },
    hub: { httpPort: 57334, csrfToken: "win-csrf-token" },
    existsSync: (target) => target === batPath || target === lsExe,
    readFileSync: () => `@echo off\r\n"${lsExe}" agentapi %*\r\n`,
    spawnImpl: ((command: string, args: readonly string[], options: Record<string, any>) => {
      captured.push({ command, args, options });
      process.nextTick(() => fake.emit("close", 0));
      return fake;
    }) as any,
  });

  assert.equal(result.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].command, lsExe);
  assert.deepEqual(captured[0].args, ["agentapi", "send-message", "conv-win", "line1\nline2 & 中文"]);
  assert.equal(captured[0].options.shell, false);
  assert.equal(captured[0].options.windowsHide, true);
  assert.equal(captured[0].options.windowsVerbatimArguments, false);
});

test("notifier probes each running job's process identity at most once per tick", async () => {
  const stateDir = tmpRoot();
  try {
    const jobDir = writeJob(stateDir, { jobId: "codex-identity-once", status: "running" });
    const meta = readMeta(jobDir);
    const nowSec = Math.floor(Date.now() / 1000);
    upsertJobMeta(stateDir, "codex-identity-once", {
      ...meta,
      pid: process.pid,
      pid_started_at: "posix:Thu Dec 24 16:30:00 2026",
      created_at: nowSec - 400,
      timeout_sec: 100_000,
      idle_timeout_sec: 100_000,
      finished_at: null,
      heartbeat_at: null,
      last_output_at: null,
    });
    fs.writeFileSync(path.join(jobDir, "stdout.log"), "working\n");

    let probes = 0;
    await runNotifierTick({
      stateDir,
      appDataDir: tmpRoot(),
      verifyDelivery: false,
      verifyIdentity: () => {
        probes += 1;
        return "match";
      },
    });
    assert.equal(probes, 1, "reconcile + supervise must share one identity probe per tick");
  } finally {
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
  }
});

test("periodic notifier ticks do not re-queue while a slow tick is still running", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  writeJob(stateDir, { jobId: "codex-slow-tick", status: "completed" });
  let releaseResolve: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let resolveCalls = 0;
  const handle = startNotifier({
    stateDir,
    appDataDir,
    verifyDelivery: false,
    intervalMs: 200,
    resolveTarget: async () => {
      resolveCalls += 1;
      if (resolveCalls === 1) await held;
      return null;
    },
    deliver: async () => ({ ok: true, detail: "" }),
  });
  try {
    const start = Date.now();
    while (resolveCalls === 0 && Date.now() - start < 1_000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(resolveCalls, 1);
    // Let at least one interval tick fire while the first tick is still blocked.
    await new Promise((resolve) => setTimeout(resolve, 260));
    releaseResolve();
    // A periodic tick must not schedule an immediate rerun; the next tick waits
    // for the interval (~400ms from start), not setImmediate right after release.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(resolveCalls, 1);
  } finally {
    handle.stop();
    releaseResolve();
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
    rmWithRetry(appDataDir);
  }
});

test("notifier routine probes use the TTL cache while timeouts force a pre-kill bypass", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const writeRunningJob = (jobId: string, timeoutSec: number) => {
      const jobDir = writeJob(stateDir, { jobId, status: "running" });
      upsertJobMeta(stateDir, jobId, {
        ...readMeta(jobDir),
        pid: process.pid,
        pid_started_at: "posix:cached-token",
        created_at: nowSec - 400,
        timeout_sec: timeoutSec,
        idle_timeout_sec: 100_000,
        finished_at: null,
        heartbeat_at: null,
        last_output_at: null,
      });
      fs.writeFileSync(path.join(jobDir, "stdout.log"), "working\n");
      return jobDir;
    };

    const routineJob = writeRunningJob("codex-cached-probe", 100_000);
    const routineCalls: Array<{ bypass: boolean | undefined }> = [];
    await runNotifierTick({
      stateDir,
      appDataDir,
      verifyDelivery: false,
      verifyIdentity: (_pid, _token, opts) => {
        routineCalls.push({ bypass: opts?.bypassCache });
        return "match";
      },
    });
    assert.deepEqual(routineCalls, [{ bypass: undefined }]);
    assert.equal(readMeta(routineJob).status, "running");

    const timeoutJob = writeRunningJob("codex-timeout-probe", 60);
    const killCalls: Array<{ bypass: boolean | undefined }> = [];
    await runNotifierTick({
      stateDir,
      appDataDir,
      verifyDelivery: false,
      verifyIdentity: (_pid, _token, opts) => {
        killCalls.push({ bypass: opts?.bypassCache });
        // Routine checks pass; the bypassing kill gate sees a reused PID and
        // skips termination so this test never signals a live vitest worker.
        return opts?.bypassCache === true ? "mismatch" : "match";
      },
    });
    assert.ok(
      killCalls.some((call) => call.bypass === true),
      "pre-kill identity verification must bypass caches",
    );
    assert.equal(readMeta(timeoutJob).status, "running");
  } finally {
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
    rmWithRetry(appDataDir);
  }
});

test("signalProcessGraceful and async terminateProcessGroup honor main-PID lead before group SIGTERM/SIGKILL", async () => {
  const gracefulSignals: string[] = [];
  assert.equal(
    signalProcessGraceful(5151, "SIGTERM", {
      platform: "darwin",
      mainPidOnly: true,
      kill: (target, sig) => {
        gracefulSignals.push(`${target}:${sig}`);
      },
    }),
    true,
  );
  assert.deepEqual(gracefulSignals, ["5151:SIGTERM"]);

  // Process exits during leadMainPidMs -> never sends -pid SIGTERM or SIGKILL.
  let clockMs = 0;
  let alive = true;
  const cleanSignals: string[] = [];
  await terminateProcessGroup(5252, 8_000, {
    platform: "darwin",
    leadMainPidMs: 3_000,
    now: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
      if (clockMs >= 500) alive = false;
    },
    isAlive: () => alive,
    kill: (target, sig) => {
      cleanSignals.push(`${target}:${sig}`);
    },
  });
  assert.deepEqual(cleanSignals, ["5252:SIGTERM"]);

  // Stubborn process escalates: main pid SIGTERM -> -pid SIGTERM -> -pid SIGKILL.
  clockMs = 0;
  const stubbornSignals: string[] = [];
  await terminateProcessGroup(5353, 8_000, {
    platform: "darwin",
    leadMainPidMs: 3_000,
    now: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
    },
    isAlive: () => true,
    kill: (target, sig) => {
      stubbornSignals.push(`${target}:${sig}`);
    },
  });
  assert.deepEqual(stubbornSignals, ["5353:SIGTERM", "-5353:SIGTERM", "-5353:SIGKILL"]);

  // Main PID exits during leadMainPidMs, but a descendant remains in `-pid`:
  // sweeps `-pid` with SIGTERM and stops without SIGKILL when the group exits.
  clockMs = 0;
  let mainAlive = true;
  let groupAlive = true;
  const orphanCleanSignals: string[] = [];
  await terminateProcessGroup(5454, 8_000, {
    platform: "darwin",
    leadMainPidMs: 3_000,
    now: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
      if (clockMs >= 300) mainAlive = false;
      if (clockMs >= 450) groupAlive = false;
    },
    isAlive: () => mainAlive,
    isGroupAlive: () => groupAlive,
    kill: (target, sig) => {
      orphanCleanSignals.push(`${target}:${sig}`);
    },
  });
  assert.deepEqual(orphanCleanSignals, ["5454:SIGTERM", "-5454:SIGTERM"]);

  // Main PID exits during leadMainPidMs, but an orphaned descendant ignores SIGTERM:
  // waits up to 500ms (not the full 8000ms grace) then escalates `-pid` SIGKILL.
  clockMs = 0;
  mainAlive = true;
  const orphanKillSignals: string[] = [];
  await terminateProcessGroup(5555, 8_000, {
    platform: "darwin",
    leadMainPidMs: 3_000,
    now: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
      if (clockMs >= 300) mainAlive = false;
    },
    isAlive: () => mainAlive,
    isGroupAlive: () => true,
    kill: (target, sig) => {
      orphanKillSignals.push(`${target}:${sig}`);
    },
  });
  assert.deepEqual(orphanKillSignals, ["5555:SIGTERM", "-5555:SIGTERM", "-5555:SIGKILL"]);
  assert.equal(clockMs, 800, "group escalation after main exit must cap at 500ms");

  // Windows graceful signal delegates to tree taskkill without /F and never calls kill().
  const winGracefulPids: number[] = [];
  assert.equal(
    signalProcessGraceful(5656, "SIGTERM", {
      platform: "win32",
      taskkillGraceful: (pid) => {
        winGracefulPids.push(pid);
        return true;
      },
      kill: () => {
        throw new Error("must not call process.kill on win32 graceful signal");
      },
    }),
    true,
  );
  assert.deepEqual(winGracefulPids, [5656]);
});

test("superviseRunningJob checks stderr mtime, defers fresh owner heartbeats, runs two-phase grace, and backfills session_id", () => {
  const stateDir = tmpRoot();
  try {
    const nowSec = 1_700_000_500;
    const jobDir = writeJob(stateDir, { jobId: "agy-grace-1", status: "running" });
    upsertJobMeta(stateDir, "agy-grace-1", {
      ...readMeta(jobDir),
      executor: "agy",
      pid: 7777,
      pid_started_at: "posix:t1",
      created_at: nowSec - 100,
      timeout_sec: 1_000,
      idle_timeout_sec: 60,
      finished_at: null,
      session_id: null,
      heartbeat_at: new Date((nowSec - 100) * 1000).toISOString(),
    });
    const stdoutPath = path.join(jobDir, "stdout.log");
    const stderrPath = path.join(jobDir, "stderr.log");
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({ event: "init", conversation_id: "agy-backfill-conv" })}\n`,
      "utf8",
    );
    fs.writeFileSync(stderrPath, "progress on stderr\n", "utf8");
    // Old stdout (90s ago) + fresh stderr (5s ago) -> NOT idle!
    fs.utimesSync(stdoutPath, nowSec - 90, nowSec - 90);
    fs.utimesSync(stderrPath, nowSec - 5, nowSec - 5);
    assert.equal(
      superviseRunningJob(jobDir, nowSec, {
        verifyIdentity: () => "match",
      }),
      "ok",
      "fresh stderr.log mtime must count as activity",
    );

    // Make both logs stale by 62s (over idle budget by 2s < 5s) with fresh owner heartbeat (3s ago) -> defer!
    fs.utimesSync(stdoutPath, nowSec - 62, nowSec - 62);
    fs.utimesSync(stderrPath, nowSec - 62, nowSec - 62);
    upsertJobMeta(stateDir, "agy-grace-1", {
      ...readMeta(jobDir),
      heartbeat_at: new Date((nowSec - 3) * 1000).toISOString(),
    });
    let signals = 0;
    assert.equal(
      superviseRunningJob(jobDir, nowSec, {
        verifyIdentity: () => "match",
        signalGraceful: () => {
          signals += 1;
          return true;
        },
      }),
      "ok",
      "fresh owner heartbeat + <5s over timeout must defer to runner.ts",
    );
    assert.equal(signals, 0);

    // Once >5s over timeout, phase 1 sends mainPidOnly SIGTERM for agy and records terminating_at.
    const seenMainPidOnly: Array<boolean | undefined> = [];
    let hardKills = 0;
    assert.equal(
      superviseRunningJob(jobDir, nowSec + 10, {
        verifyIdentity: () => "match",
        graceSec: 10,
        signalGraceful: (_pid, opts) => {
          seenMainPidOnly.push(opts?.mainPidOnly);
          return true;
        },
        terminate: () => {
          hardKills += 1;
          return true;
        },
      }),
      "terminating",
    );
    assert.deepEqual(seenMainPidOnly, [true]);
    assert.equal(hardKills, 0);
    assert.equal(readMeta(jobDir).terminating_at, nowSec + 10);
    assert.equal(readMeta(jobDir).terminating_reason, "idle");

    // Within grace window while alive -> still terminating, no hard kill.
    assert.equal(
      superviseRunningJob(jobDir, nowSec + 15, {
        verifyIdentity: () => "match",
        graceSec: 10,
        terminate: () => {
          hardKills += 1;
          return true;
        },
      }),
      "terminating",
    );
    assert.equal(hardKills, 0);

    // If process dies cleanly during grace, reconcileOrphanedJob leaves it alone
    // and superviseRunningJob finalizes timed_out + backfills session_id.
    assert.equal(
      reconcileOrphanedJob(jobDir, nowSec + 16, {
        verifyIdentity: () => "dead",
      }),
      false,
    );
    assert.equal(
      superviseRunningJob(jobDir, nowSec + 16, {
        verifyIdentity: () => "dead",
        graceSec: 10,
        terminate: () => {
          hardKills += 1;
          return true;
        },
      }),
      "timed_out",
    );
    assert.equal(hardKills, 0, "clean exit during grace must never trigger SIGKILL");
    const finished = readMeta(jobDir);
    assert.equal(finished.status, "timed_out");
    assert.equal(finished.timeout_reason, "idle");
    assert.equal(finished.session_id, "agy-backfill-conv");

    // Test escalation after grace expires when process stays alive.
    const stuckDir = writeJob(stateDir, { jobId: "agy-stuck-2", status: "running" });
    upsertJobMeta(stateDir, "agy-stuck-2", {
      ...readMeta(stuckDir),
      executor: "agy",
      pid: 8888,
      created_at: nowSec - 200,
      timeout_sec: 60,
      finished_at: null,
      session_id: null,
    });
    fs.writeFileSync(
      path.join(stuckDir, "stdout.log"),
      `${JSON.stringify({ event: "init", conversation_id: "agy-escalated-conv" })}\n`,
      "utf8",
    );
    assert.equal(
      superviseRunningJob(stuckDir, nowSec, {
        verifyIdentity: () => "match",
        graceSec: 10,
        signalGraceful: () => true,
        terminate: () => {
          hardKills += 1;
          return true;
        },
      }),
      "terminating",
    );
    assert.equal(hardKills, 0);
    assert.equal(
      superviseRunningJob(stuckDir, nowSec + 10, {
        verifyIdentity: () => "match",
        graceSec: 10,
        terminate: () => {
          hardKills += 1;
          return true;
        },
      }),
      "timed_out",
    );
    assert.equal(hardKills, 1);
    assert.equal(readMeta(stuckDir).session_id, "agy-escalated-conv");

    // Orphan reconciliation also backfills missing session_id from stdout.log.
    const orphanDir = writeJob(stateDir, { jobId: "agy-orphan-3", status: "running" });
    upsertJobMeta(stateDir, "agy-orphan-3", {
      ...readMeta(orphanDir),
      executor: "agy",
      pid: 999999,
      created_at: nowSec - 200,
      finished_at: null,
      session_id: null,
    });
    const orphanStdout = path.join(orphanDir, "stdout.log");
    fs.writeFileSync(
      orphanStdout,
      `${JSON.stringify({ event: "init", conversation_id: "agy-orphan-conv" })}\n`,
      "utf8",
    );
    fs.utimesSync(orphanStdout, nowSec - 60, nowSec - 60);
    assert.equal(
      reconcileOrphanedJob(orphanDir, nowSec, {
        verifyIdentity: () => "dead",
      }),
      true,
    );
    assert.equal(readMeta(orphanDir).status, "interrupted");
    assert.equal(readMeta(orphanDir).session_id, "agy-orphan-conv");
  } finally {
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
  }
});

test("superviseRunningJob falls back to hard terminate on win32 when graceful taskkill fails for a live console process", () => {
  const stateDir = tmpRoot();
  try {
    const nowSec = 1_700_000_900;
    const winDir = writeJob(stateDir, { jobId: "codex-win-console-1", status: "running" });
    upsertJobMeta(stateDir, "codex-win-console-1", {
      ...readMeta(winDir),
      executor: "codex",
      pid: 6161,
      pid_started_at: "win32:t1",
      created_at: nowSec - 200,
      timeout_sec: 60,
      finished_at: null,
    });
    fs.writeFileSync(path.join(winDir, "stdout.log"), "working\n", "utf8");

    const killedPids: number[] = [];
    assert.equal(
      superviseRunningJob(winDir, nowSec, {
        platform: "win32",
        verifyIdentity: () => "match",
        signalGraceful: () => false,
        terminate: (pid) => {
          killedPids.push(pid);
          return true;
        },
      }),
      "timed_out",
    );
    assert.deepEqual(killedPids, [6161]);
    assert.equal(readMeta(winDir).status, "timed_out");
    assert.equal(readMeta(winDir).timeout_reason, "wall_clock");

    // POSIX keeps returning "skipped" without escalating to SIGKILL in Phase 1.
    const posixDir = writeJob(stateDir, { jobId: "codex-posix-phase1-2", status: "running" });
    upsertJobMeta(stateDir, "codex-posix-phase1-2", {
      ...readMeta(posixDir),
      executor: "codex",
      pid: 6262,
      pid_started_at: "posix:t2",
      created_at: nowSec - 200,
      timeout_sec: 60,
      finished_at: null,
    });
    fs.writeFileSync(path.join(posixDir, "stdout.log"), "working\n", "utf8");

    let posixKills = 0;
    assert.equal(
      superviseRunningJob(posixDir, nowSec, {
        platform: "linux",
        verifyIdentity: () => "match",
        signalGraceful: () => false,
        terminate: () => {
          posixKills += 1;
          return true;
        },
      }),
      "skipped",
    );
    assert.equal(posixKills, 0);
    assert.equal(readMeta(posixDir).status, "running");
  } finally {
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
  }
});

test("buildNotification emits human-login guidance for auth_required and safe-retry guidance for network_error", () => {
  const baseJob: JobSnapshot = {
    job_id: "agy-010219-auth",
    status: "failed",
    task_title: "Refactor auth",
    exit_code: 1,
    summary: "Antigravity CLI is not signed in. Run `agy login` first.",
    worktree_branch: null,
    batch_id: null,
    origin_conversation_id: "6819f072-f163-4ab9-bdf7-cf18edf3ec6b",
    notified_at: null,
  };

  const authMsg = buildNotification([{ ...baseJob, failure_code: "auth_required" }]);
  assert.match(authMsg, /auth_required/);
  assert.match(authMsg, /人工.*登录/);
  assert.match(authMsg, /切勿盲目 resume_task/);
  assert.match(authMsg, /切换执行器/);
  assert.doesNotMatch(authMsg, /勿将底层子任务处理推给用户/);

  const netMsg = buildNotification([
    {
      ...baseJob,
      job_id: "agy-010219-net",
      failure_code: "network_error",
      summary: 'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    },
  ]);
  assert.match(netMsg, /network_error/);
  assert.match(netMsg, /瞬时异常/);
  assert.match(netMsg, /重试/);
  assert.doesNotMatch(netMsg, /切勿盲目 resume_task/);

  // readJobSnapshot derives auth_required and network_error from persisted failure_reason / stderr.
  const stateDir = tmpRoot();
  try {
    const authDir = path.join(stateDir, "jobs", "agy-snap-auth");
    fs.mkdirSync(authDir, { recursive: true });
    upsertJobMeta(stateDir, "agy-snap-auth", {
      job_id: "agy-snap-auth",
      executor: "agy",
      status: "failed",
      exit_code: 1,
      failure_reason: "Not signed in. Run `agy login`.",
    });
    assert.equal(readJobSnapshot(authDir)?.failure_code, "auth_required");

    const netDir = path.join(stateDir, "jobs", "agy-snap-net");
    fs.mkdirSync(netDir, { recursive: true });
    upsertJobMeta(stateDir, "agy-snap-net", {
      job_id: "agy-snap-net",
      executor: "agy",
      status: "failed",
      exit_code: 1,
    });
    fs.writeFileSync(
      path.join(netDir, "stderr.log"),
      'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n',
      "utf8",
    );
    assert.equal(readJobSnapshot(netDir)?.failure_code, "network_error");
  } finally {
    closeStateDb(stateDir);
    rmWithRetry(stateDir);
  }
});
