import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { conversationIdlePath } from "../shared/constants";
import {
  cancelWakeInflight,
  claimWakeInflight,
} from "../shared/panel_session";
import { readConversationStepHead } from "../adapters/agy/conversation_store";
import {
  addPendingCompletion,
  conversationTopicSwitched,
  readConversationJobs,
  holdPendingCompletions,
  listPendingCompletions,
  pendingCompletionSummary,
  pruneStalePendingCompletions,
  readPendingCompletions,
  writePendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import {
  reportPendingCompletions,
  runAutoReturnTick,
  runNotifierTick,
  verifyWakeDelivery,
} from "./notifier";

const CONV = "a1a1a1a1-1111-4111-8111-111111111111";
const CONV_B = "b2b2b2b2-2222-4222-8222-222222222222";
const CONV_C = "c3c3c3c3-3333-4333-8333-333333333333";
const CONV_D = "d4d4d4d4-4444-4444-8444-444444444444";
const CONV_E = "e5e5e5e5-5555-4555-8555-555555555555";
const CONV_F = "f6f6f6f6-6666-4666-8666-666666666666";
const CONV_G = "a7a7a7a7-7777-4777-8777-777777777777";
const CONV_H = "b8b8b8b8-8888-4888-8888-888888888888";
const CONV_I = "c9c9c9c9-9999-4999-8999-999999999999";

const NOW = 1_900_000_000;
const NOW_MS = NOW * 1000;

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

function tmp(prefix = "brawn-auto-return-"): string {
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

function transcriptPath(appDataDir: string, conversationId: string): string {
  return path.join(
    appDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function writeTranscript(
  appDataDir: string,
  conversationId: string,
  userTimestamps: number[],
  mtimeSec = NOW - 120,
): void {
  const target = transcriptPath(appDataDir, conversationId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const rows = userTimestamps.map((stamp, index) => ({
    step_index: index,
    type: "USER_INPUT",
    created_at: stamp,
    content: "user message",
  }));
  fs.writeFileSync(
    target,
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    "utf8",
  );
  fs.utimesSync(target, mtimeSec, mtimeSec);
}

function writeIdle(
  stateDir: string,
  conversationId: string,
  fullyIdle: boolean,
  atSec = NOW,
): void {
  const target = conversationIdlePath(conversationId, stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    JSON.stringify({ conversation_id: conversationId, fully_idle: fullyIdle, at: atSec }),
    "utf8",
  );
}

function seedJob(
  stateDir: string,
  meta: {
    jobId: string;
    conversationId: string;
    batchId?: string | null;
    createdAt: number;
    finishedAt?: number | null;
  },
): void {
  const jobDir = path.join(stateDir, "jobs", meta.jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify({
      job_id: meta.jobId,
      status: "completed",
      origin_conversation_id: meta.conversationId,
      batch_id: meta.batchId ?? null,
      created_at: meta.createdAt,
      finished_at: meta.finishedAt ?? null,
      notified_at: meta.createdAt,
    }),
    "utf8",
  );
}

function addItem(
  stateDir: string,
  conversationId: string,
  overrides: Partial<PendingCompletion> = {},
): PendingCompletion {
  const id = overrides.id ?? `job-${Math.random().toString(36).slice(2, 8)}`;
  return addPendingCompletion(stateDir, {
    id,
    job_id: overrides.job_id ?? id,
    conversation_id: conversationId,
    batch_id: "batch-a",
    task_title: "completed task",
    status: "completed",
    summary: "done",
    message: "[Brawn] completed task done",
    created_at: NOW - 30,
    wake_deferred_at: NOW - 20,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
    hold_manual: false,
    hold_reason: null,
    auto_return_at: null,
    last_user_turn_count: 1,
    last_user_ts: 1000,
    auto_return_attempts: 0,
    ...overrides,
  });
}

interface RunOptions {
  stateDir: string;
  appDataDir: string;
  mode?: "auto_after_grace" | "manual";
  graceSec?: number;
  deliver?: (conversationId: string, message: string) => Promise<{ ok: boolean; detail: string }>;
  resolveTarget?: () => any;
  nowSec?: number;
  brainRpcResult?: boolean | null;
}

async function run(options: RunOptions) {
  const sends: Array<{ conversationId: string; message: string }> = [];
  const result = await runAutoReturnTick({
    stateDir: options.stateDir,
    appDataDir: options.appDataDir,
    now: () => options.nowSec ?? NOW,
    interjectedWakeMode: options.mode,
    interjectedWakeGraceSec: options.graceSec ?? 15,
    brainRpcResult: options.brainRpcResult,
    resolveTarget: options.resolveTarget ?? testTarget,
    verifyDelivery: false,
    deliver:
      options.deliver ??
      (async (conversationId, message) => {
        sends.push({ conversationId, message });
        return { ok: true, detail: "" };
      }),
  });
  return { result, sends };
}

test("busy brain keeps an interjected completion in waiting_idle and never wakes it", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeTranscript(appDataDir, CONV, [1000]);
    writeIdle(stateDir, CONV, false, NOW - 1);
    addItem(stateDir, CONV, {
      id: "busy-job",
      auto_return_at: NOW_MS + 5_000,
    });

    const { result, sends } = await run({ stateDir, appDataDir });
    assert.equal(sends.length, 0, "must never interrupt an active turn");
    assert.equal(result.reported.length, 0);
    assert.ok(result.skipped.some((entry) => /conversation busy/.test(entry.reason)));
    const [item] = readPendingCompletions(stateDir);
    assert.equal(item.auto_return_at, null, "a busy turn clears the countdown");
    assert.equal(item.hold_manual, false);
    const [summary] = pendingCompletionSummary([item], { mode: "auto_after_grace" });
    assert.equal(summary.auto_return_status, "waiting_idle");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("auto-returns after continuous idle reaches the grace window", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeTranscript(appDataDir, CONV_B, [1000]);
    writeIdle(stateDir, CONV_B, true, NOW - 20);
    addItem(stateDir, CONV_B, { id: "auto-job" });

    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(sends.length, 1);
    assert.match(sends[0].message, /\[wake:brw-/);
    assert.deepEqual(result.reported[0].ids, ["auto-job"]);
    assert.equal(listPendingCompletions(stateDir, CONV_B).length, 0);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("already-idle brain past grace delivers a newly finished completion immediately without a fresh grace wait", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    // Brain has been confirmed idle for 25s (> 15s grace), and the job JUST finished 1s ago.
    writeTranscript(appDataDir, CONV_B, [1000, NOW - 35], NOW - 25);
    writeIdle(stateDir, CONV_B, true, NOW - 25);
    seedJob(stateDir, {
      jobId: "just-finished-job",
      conversationId: CONV_B,
      batchId: "batch-fast",
      createdAt: NOW - 40,
      finishedAt: NOW - 1,
    });
    addItem(stateDir, CONV_B, {
      id: "just-finished-job",
      batch_id: "batch-fast",
      created_at: NOW - 40,
      wake_deferred_at: NOW - 1,
      last_user_turn_count: 2,
      last_user_ts: NOW - 35,
    });

    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(sends.length, 1, "must not wait a fresh 15s after job completion when brain is already idle");
    assert.deepEqual(result.reported[0].ids, ["just-finished-job"]);
    assert.equal(listPendingCompletions(stateDir, CONV_B).length, 0);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("a new user message during the grace window restarts the quiet timer", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    // The user spoke again after the completion was deferred.
    writeTranscript(appDataDir, CONV_C, [1000, NOW - 30], NOW - 30);
    writeIdle(stateDir, CONV_C, true, NOW - 2);
    addItem(stateDir, CONV_C, {
      id: "resumed-job",
      auto_return_at: NOW_MS + 30_000,
    });

    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(sends.length, 0);
    assert.ok(result.skipped.some((entry) => /user spoke again/.test(entry.reason)));
    const [item] = readPendingCompletions(stateDir);
    assert.equal(item.auto_return_at, null, "countdown restarts only after the new turn is answered");
    assert.equal(item.last_user_turn_count, 2, "anchor snapshot advances to the new interjection");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("a newer different batch flips to manual while same-batch siblings still auto-return", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    // Conversation C: sibling in the same batch is NOT a topic switch.
    writeTranscript(appDataDir, CONV_D, [1000]);
    writeIdle(stateDir, CONV_D, true, NOW - 20);
    seedJob(stateDir, {
      jobId: "sibling-self",
      conversationId: CONV_D,
      batchId: "batch-a",
      createdAt: NOW - 100,
    });
    seedJob(stateDir, {
      jobId: "sibling-other",
      conversationId: CONV_D,
      batchId: "batch-a",
      createdAt: NOW - 5,
    });
    addItem(stateDir, CONV_D, {
      id: "sibling-self",
      batch_id: "batch-a",
      last_user_ts: 1000,
    });

    // Conversation E: a newer unrelated batch is a topic switch.
    writeTranscript(appDataDir, CONV_E, [1000]);
    writeIdle(stateDir, CONV_E, true, NOW - 20);
    seedJob(stateDir, {
      jobId: "topic-self",
      conversationId: CONV_E,
      batchId: "batch-a",
      createdAt: NOW - 100,
    });
    addItem(stateDir, CONV_E, {
      id: "topic-self",
      batch_id: "batch-a",
      last_user_ts: 1000,
    });
    // Seed the newer batch after the inbox entry exists: the sidebar's lazy
    // prune protects held/counting items, but a brand-new auto item is
    // intentionally prunable until the auto tick classifies it.
    seedJob(stateDir, {
      jobId: "topic-new",
      conversationId: CONV_E,
      batchId: "batch-b",
      createdAt: NOW - 5,
    });

    const { result, sends } = await run({
      stateDir,
      appDataDir,
      graceSec: 0,
      resolveTarget: testTarget,
    });
    const byConversation = new Map(sends.map((send) => [send.conversationId, send]));
    assert.ok(byConversation.has(CONV_D), "same-batch sibling must still auto-return");
    assert.equal(byConversation.has(CONV_E), false, "a new topic must not be interrupted");
    assert.equal(listPendingCompletions(stateDir, CONV_D).length, 0);

    const [held] = listPendingCompletions(stateDir, CONV_E);
    assert.equal(held.hold_manual, true);
    assert.equal(held.hold_reason, "topic_switched");
    assert.equal(held.auto_return_at, null);
    const [summary] = pendingCompletionSummary([held], { mode: "auto_after_grace" });
    assert.equal(summary.auto_return_status, "manual_topic_switched");
    assert.ok(
      result.skipped.some(
        (entry) => entry.conversation_id === CONV_E && /topic switched/.test(entry.reason),
      ),
    );
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("hold_pending pauses auto-return until the user explicitly reports or dismisses", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeTranscript(appDataDir, CONV_F, [1000]);
    writeIdle(stateDir, CONV_F, true, NOW - 20);
    addItem(stateDir, CONV_F, { id: "held-job" });
    const held = holdPendingCompletions(stateDir, {
      conversationId: CONV_F,
      ids: ["held-job"],
    });
    assert.equal(held[0].hold_manual, true);
    assert.equal(held[0].hold_reason, "user_held");
    assert.equal(held[0].auto_return_at, null);

    const { sends } = await run({ stateDir, appDataDir, graceSec: 0 });
    assert.equal(sends.length, 0, "a held item must never auto-return");
    assert.equal(listPendingCompletions(stateDir, CONV_F).length, 1);

    const outcome = await reportPendingCompletions({
      stateDir,
      conversationId: CONV_F,
      ids: ["held-job"],
      nowSec: NOW,
      appDataDir,
      resolveTarget: testTarget,
      verifyDelivery: false,
      deliver: async () => ({ ok: true, detail: "" }),
    });
    assert.equal(outcome.ok, true);
    assert.equal(listPendingCompletions(stateDir, CONV_F).length, 0);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("manual mode preserves strict manual confirmation even when idle past the grace window", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeTranscript(appDataDir, CONV_G, [1000]);
    writeIdle(stateDir, CONV_G, true, NOW - 500);
    addItem(stateDir, CONV_G, { id: "manual-job" });

    const { result, sends } = await run({
      stateDir,
      appDataDir,
      mode: "manual",
      graceSec: 0,
    });
    assert.equal(sends.length, 0);
    assert.ok(result.skipped.some((entry) => /manual/.test(entry.reason)));
    const [item] = readPendingCompletions(stateDir);
    assert.equal(item.hold_manual, true);
    assert.equal(item.hold_reason, "manual_mode");
    const [summary] = pendingCompletionSummary([item], { mode: "manual" });
    assert.equal(summary.auto_return_status, "manual_mode");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("failed delivery or an unresolved owner hub never confirms pending items", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeTranscript(appDataDir, CONV_H, [1000]);
    writeIdle(stateDir, CONV_H, true, NOW - 20);
    addItem(stateDir, CONV_H, { id: "lossy-job" });

    // 1) Owner hub unavailable: report_pending fails closed.
    const noOwner = await run({
      stateDir,
      appDataDir,
      graceSec: 0,
      resolveTarget: () => null,
    });
    assert.equal(noOwner.sends.length, 0);
    assert.ok(noOwner.result.skipped.some((entry) => /delivery failed/.test(entry.reason)));
    let [item] = readPendingCompletions(stateDir);
    assert.equal(item.id, "lossy-job");
    assert.equal(item.auto_return_attempts, 1);
    assert.ok(
      typeof item.auto_return_at === "number" && item.auto_return_at > NOW_MS,
      "failure backs off instead of tight-looping",
    );

    // 2) The transport itself reports failure: still unconfirmed.
    // The retry lease must be respected: an immediate second tick is held.
    const immediate = await run({
      stateDir,
      appDataDir,
      graceSec: 0,
      deliver: async () => ({ ok: false, detail: "agentapi exited 1" }),
    });
    assert.equal(immediate.sends.length, 0);
    assert.ok(
      immediate.result.skipped.some((entry) => /retry backoff/.test(entry.reason)),
      "grace_sec=0 must not bypass the failure backoff",
    );
    const failed = await run({
      stateDir,
      appDataDir,
      graceSec: 0,
      nowSec: NOW + 60,
      deliver: async () => ({ ok: false, detail: "agentapi exited 1" }),
    });
    assert.equal(failed.sends.length, 0);
    assert.equal(failed.result.reported.length, 0);
    [item] = readPendingCompletions(stateDir);
    assert.equal(item.id, "lossy-job");
    assert.equal(item.auto_return_attempts, 2);
    assert.equal(listPendingCompletions(stateDir, CONV_H).length, 1);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("grace_sec === 0 auto-returns immediately once the conversation is idle", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeTranscript(appDataDir, CONV_I, [1000]);
    writeIdle(stateDir, CONV_I, true, NOW);
    addItem(stateDir, CONV_I, { id: "instant-job", wake_deferred_at: NOW - 1 });

    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 0 });
    assert.equal(sends.length, 1);
    assert.deepEqual(result.reported[0].ids, ["instant-job"]);
    assert.equal(listPendingCompletions(stateDir, CONV_I).length, 0);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("pending summary exposes counting_down only while a target is persisted", () => {
  const base: PendingCompletion = {
    id: "summary-job",
    job_id: "summary-job",
    conversation_id: CONV,
    batch_id: "batch-a",
    task_title: null,
    status: "completed",
    summary: null,
    message: "done",
    created_at: NOW - 30,
    wake_deferred_at: NOW - 20,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
    hold_manual: false,
    hold_reason: null,
    auto_return_at: NOW_MS + 12_000,
    auto_return_attempts: 0,
  };
  const [counting] = pendingCompletionSummary([base], {
    mode: "auto_after_grace",
    graceSec: 15,
  });
  assert.equal(counting.auto_return_status, "counting_down");
  assert.equal(counting.auto_return_at, NOW_MS + 12_000);
  assert.equal(counting.grace_sec, 15);

  const [waiting] = pendingCompletionSummary([{ ...base, auto_return_at: null }]);
  assert.equal(waiting.auto_return_status, "waiting_idle");

  const [manual] = pendingCompletionSummary([base], { mode: "manual" });
  assert.equal(manual.auto_return_status, "manual_mode");

  const [topic] = pendingCompletionSummary([
    { ...base, hold_manual: true, hold_reason: "topic_switched", auto_return_at: null },
  ]);
  assert.equal(topic.auto_return_status, "manual_topic_switched");
});

test("pruneStalePendingCompletions never wipes an active countdown or topic-switch card", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, {
      jobId: "old-a",
      conversationId: CONV,
      batchId: "batch-old",
      createdAt: NOW - 300,
    });
    seedJob(stateDir, {
      jobId: "new-b",
      conversationId: CONV,
      batchId: "batch-new",
      createdAt: NOW - 10,
    });
    addItem(stateDir, CONV, {
      id: "counting",
      batch_id: "batch-old",
      wake_deferred_at: NOW - 20,
      auto_return_at: NOW_MS + 10_000,
    });
    addItem(stateDir, CONV, {
      id: "switched",
      batch_id: "batch-old",
      wake_deferred_at: NOW - 20,
      hold_manual: true,
      hold_reason: "topic_switched",
      auto_return_at: null,
    });
    addItem(stateDir, CONV, {
      id: "user-held",
      batch_id: "batch-old",
      wake_deferred_at: NOW - 20,
      hold_manual: true,
      hold_reason: "user_held",
      auto_return_at: null,
    });
    addItem(stateDir, CONV, {
      id: "manual-mode",
      batch_id: "batch-old",
      wake_deferred_at: NOW - 20,
      hold_manual: true,
      hold_reason: "manual_mode",
      auto_return_at: null,
    });
    addItem(stateDir, CONV, {
      id: "legacy-stale",
      batch_id: "batch-old",
      wake_deferred_at: NOW - 20,
      auto_return_at: null,
      hold_manual: undefined,
    });
    // Current-generation, unheld, inactive item: prunable by design.
    writePendingCompletions(stateDir, [
      ...readPendingCompletions(stateDir),
      {
        id: "unheld-inactive",
        job_id: "unheld-inactive",
        conversation_id: CONV,
        batch_id: "batch-old",
        task_title: "stale auto item",
        status: "completed",
        summary: "done",
        message: "[Brawn] stale auto item",
        created_at: NOW - 30,
        wake_deferred_at: NOW - 20,
        wake_deferred_reason: "user_moved_on",
        confirmed_at: null,
        confirmed_by: null,
        hold_manual: false,
        hold_reason: null,
        auto_return_at: null,
        auto_return_retry_after: null,
        auto_return_attempts: 0,
      },
    ]);

    const pruned = pruneStalePendingCompletions(stateDir, CONV);
    assert.deepEqual(pruned.map((item) => item.id).sort(), [
      "legacy-stale",
      "unheld-inactive",
    ]);
    assert.deepEqual(
      listPendingCompletions(stateDir, CONV).map((item) => item.id).sort(),
      ["counting", "manual-mode", "switched", "user-held"],
    );
  } finally {
    cleanup(stateDir);
  }
});

test("auto-return records manual mode and topic switches on existing pending items", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    const manualConversation = "d1d1d1d1-1111-4111-8111-111111111111";
    writeTranscript(appDataDir, manualConversation, [1000, 2000]);
    addItem(stateDir, manualConversation, { id: "manual-job" });
    const manual = await run({ stateDir, appDataDir, mode: "manual" });
    assert.equal(manual.sends.length, 0, "manual mode must not wake");
    const [manualItem] = listPendingCompletions(stateDir, manualConversation);
    assert.equal(manualItem.hold_manual, true);
    assert.equal(manualItem.hold_reason, "manual_mode");

    // A newer different batch at completion time flips a normal item to a
    // topic-switch card immediately.
    const topicConversation = "e2e2e2e2-2222-4222-8222-222222222222";
    writeTranscript(appDataDir, topicConversation, [1000, 2000]);
    seedJob(stateDir, {
      jobId: "topic-newer",
      conversationId: topicConversation,
      batchId: "batch-b",
      createdAt: NOW - 10,
    });
    addItem(stateDir, topicConversation, { id: "topic-self" });
    const topic = await run({ stateDir, appDataDir, mode: "auto_after_grace", graceSec: 15 });
    assert.equal(topic.sends.length, 0);
    const [topicItem] = listPendingCompletions(stateDir, topicConversation);
    assert.equal(topicItem.hold_manual, true);
    assert.equal(topicItem.hold_reason, "topic_switched");
    assert.equal(topicItem.auto_return_at, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("a pre-interjection Stop hook is not accepted as idle proof", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "11111111-aaaa-4bbb-8ccc-111111111111";
  try {
    // The user interjected at NOW-100; the only Stop hook is from BEFORE it.
    writeTranscript(appDataDir, conversation, [1000, NOW - 100], NOW - 100);
    writeIdle(stateDir, conversation, true, NOW - 800);
    addItem(stateDir, conversation, {
      id: "stale-stop-job",
      last_user_turn_count: 2,
      last_user_ts: NOW - 100,
      wake_deferred_at: NOW - 20,
    });

    const first = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(first.sends.length, 0);
    assert.ok(
      first.result.skipped.some((entry) =>
        /no_post_interjection_idle_proof/.test(entry.reason),
      ),
    );
    let [item] = readPendingCompletions(stateDir);
    assert.equal(item.auto_return_at, null);

    // A genuinely post-interjection idle event now anchors the countdown.
    writeIdle(stateDir, conversation, true, NOW - 5);
    const second = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(second.sends.length, 0);
    [item] = readPendingCompletions(stateDir);
    assert.equal(
      item.auto_return_at,
      (NOW - 5) * 1000 + 15_000,
      "grace must start from the post-interjection idle timestamp",
    );
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("transcript-pending evidence after a Stop keeps the completion waiting", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "22222222-bbbb-4ccc-8ddd-222222222222";
  try {
    // User turn at NOW-20, Stop at NOW-10, then a pending tool call at NOW-5:
    // the Stop is post-interjection but the transcript moved after it.
    const target = transcriptPath(appDataDir, conversation);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: NOW - 20 }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: NOW - 5,
          tool_calls: [{ name: "wait" }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    fs.utimesSync(target, NOW - 5, NOW - 5);
    writeIdle(stateDir, conversation, true, NOW - 10);
    addItem(stateDir, conversation, {
      id: "pending-transcript-job",
      last_user_turn_count: 1,
      last_user_ts: NOW - 20,
      wake_deferred_at: NOW - 20,
    });

    const result = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(result.sends.length, 0);
    assert.ok(
      result.result.skipped.some((entry) =>
        /transcript_pending_after_stop/.test(entry.reason),
      ),
    );
    assert.equal(readPendingCompletions(stateDir)[0].auto_return_at, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("an active LS RPC run state fails closed even with a post-interjection Stop", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "33333333-cccc-4ddd-8eee-333333333333";
  try {
    writeTranscript(appDataDir, conversation, [1000], NOW - 100);
    writeIdle(stateDir, conversation, true, NOW - 5);
    addItem(stateDir, conversation, {
      id: "rpc-running-job",
      last_user_ts: 1000,
      wake_deferred_at: NOW - 20,
    });

    const result = await run({
      stateDir,
      appDataDir,
      graceSec: 0,
      brainRpcResult: true,
    });
    assert.equal(result.sends.length, 0);
    assert.ok(
      result.result.skipped.some((entry) => /ls_rpc_running/.test(entry.reason)),
    );
    assert.equal(readPendingCompletions(stateDir)[0].auto_return_at, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("retry backoff survives grace_sec=0 and eventually exhausts into manual hold", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "44444444-dddd-4eee-8fff-444444444444";
  try {
    writeTranscript(appDataDir, conversation, [1000], NOW - 120);
    writeIdle(stateDir, conversation, true, NOW - 20);
    addItem(stateDir, conversation, {
      id: "retry-job",
      last_user_ts: 1000,
      auto_return_attempts: 0,
    });
    let deliveries = 0;
    const failing = async () => {
      deliveries += 1;
      return { ok: false, detail: "temporary hub failure" };
    };

    // First failure records the retry lease.
    await run({ stateDir, appDataDir, graceSec: 0, deliver: failing });
    assert.equal(deliveries, 1);
    let [item] = readPendingCompletions(stateDir);
    assert.ok(typeof item.auto_return_retry_after === "number");
    const retryAt = item.auto_return_retry_after as number;
    assert.ok(retryAt > NOW_MS);

    // Immediate next tick must not deliver again despite grace_sec=0.
    const held = await run({ stateDir, appDataDir, graceSec: 0, deliver: failing });
    assert.equal(deliveries, 1);
    assert.ok(held.result.skipped.some((entry) => /retry backoff/.test(entry.reason)));

    // Drive attempts to the cap; the item then becomes a manual card.
    for (let attempt = 2; attempt <= 8; attempt += 1) {
      // Keep the post-interjection Stop fresh for the simulated clock advance.
      writeIdle(stateDir, conversation, true, NOW + attempt * 3600 - 10);
      await run({
        stateDir,
        appDataDir,
        graceSec: 0,
        nowSec: NOW + attempt * 3600,
        deliver: failing,
      });
    }
    [item] = readPendingCompletions(stateDir);
    assert.equal(item.hold_manual, true);
    assert.equal(item.auto_return_at, null);
    assert.equal(item.auto_return_retry_after, null);
    assert.equal(item.auto_return_attempts, 8);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("holding an item while delivery is in flight keeps it unconfirmed", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "55555555-eeee-4fff-8aaa-555555555555";
  try {
    writeTranscript(appDataDir, conversation, [1000], NOW - 120);
    writeIdle(stateDir, conversation, true, NOW - 20);
    addItem(stateDir, conversation, { id: "hold-during-delivery", last_user_ts: 1000 });

    const result = await run({
      stateDir,
      appDataDir,
      graceSec: 0,
      deliver: async () => {
        holdPendingCompletions(stateDir, {
          conversationId: conversation,
          ids: ["hold-during-delivery"],
        });
        return { ok: true, detail: "" };
      },
    });
    assert.equal(result.result.reported.length, 0);
    const [item] = listPendingCompletions(stateDir, conversation);
    assert.equal(item.id, "hold-during-delivery");
    assert.equal(item.hold_manual, true);
    assert.equal(item.hold_reason, "user_held");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("manual report and auto-return race share one atomic wake claim", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "66666666-ffff-4aaa-8bbb-666666666666";
  try {
    writeTranscript(appDataDir, conversation, [1000], NOW - 120);
    writeIdle(stateDir, conversation, true, NOW - 20);
    addItem(stateDir, conversation, { id: "race-job", last_user_ts: 1000 });

    const sends: string[] = [];
    const deliver = async (_conversation: string, message: string) => {
      sends.push(message);
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { ok: true, detail: "" };
    };
    const [manual, auto] = await Promise.all([
      reportPendingCompletions({
        stateDir,
        conversationId: conversation,
        ids: ["race-job"],
        nowSec: NOW,
        appDataDir,
        resolveTarget: testTarget,
        verifyDelivery: false,
        deliver,
      }),
      runAutoReturnTick({
        stateDir,
        appDataDir,
        now: () => NOW,
        interjectedWakeGraceSec: 0,
        resolveTarget: testTarget,
        verifyDelivery: false,
        deliver,
      }),
    ]);
    assert.equal(sends.length, 1, "exactly one caller may inject a wake");
    assert.ok(
      manual.ok || auto.reported.length === 1,
      "the winning path must report the item",
    );
    assert.equal(listPendingCompletions(stateDir, conversation).length, 0);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("absent DB requires a real marker or transcript advance for verification", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "77777777-aaaa-4bbb-8ccc-777777777777";
  try {
    writeTranscript(appDataDir, conversation, [1000], NOW - 120);
    const baseline = readConversationStepHead(conversation, {
      agyDataDir: appDataDir,
    });
    assert.equal(baseline.db.available, false);

    const unverified = await verifyWakeDelivery({
      conversationId: conversation,
      wakeToken: "gmw-absent",
      baseline,
      agyDataDir: appDataDir,
      timeoutMs: 20,
      pollMs: 5,
      readMarker: () => false,
    });
    assert.equal(unverified.verified, false);
    assert.match(unverified.reason, /db_absent_no_marker|db_absent/);

    const marker = await verifyWakeDelivery({
      conversationId: conversation,
      wakeToken: "gmw-absent",
      baseline,
      agyDataDir: appDataDir,
      timeoutMs: 20,
      pollMs: 5,
      readMarker: () => true,
    });
    assert.equal(marker.verified, true);

    const optedOut = await verifyWakeDelivery({
      conversationId: conversation,
      wakeToken: "gmw-absent",
      baseline,
      agyDataDir: appDataDir,
      timeoutMs: 20,
      pollMs: 5,
      verifyDelivery: false,
      readMarker: () => false,
    });
    assert.equal(optedOut.verified, true);
    assert.equal(optedOut.reason, "verification_disabled");

    // The explicit report path must not confirm items on an absent DB.
    writeIdle(stateDir, conversation, true, NOW - 20);
    addItem(stateDir, conversation, { id: "absent-db-job", last_user_ts: 1000 });
    const reported = await reportPendingCompletions({
      stateDir,
      conversationId: conversation,
      ids: ["absent-db-job"],
      nowSec: NOW,
      appDataDir,
      resolveTarget: testTarget,
      verifyTimeoutMs: 20,
      verifyPollMs: 5,
      deliver: async () => ({ ok: true, detail: "" }),
    });
    assert.equal(reported.ok, false);
    assert.match(reported.detail, /unverified/);
    assert.equal(listPendingCompletions(stateDir, conversation).length, 1);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("report_pending scrubs CSRF material from custom deliver failures", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "88888888-bbbb-4ccc-8ddd-888888888888";
  try {
    addItem(stateDir, conversation, { id: "scrub-job", last_user_ts: 1000 });
    const thrown = await reportPendingCompletions({
      stateDir,
      conversationId: conversation,
      ids: ["scrub-job"],
      nowSec: NOW,
      appDataDir,
      resolveTarget: testTarget,
      verifyDelivery: false,
      deliver: async () => {
        throw new Error(`child echoed ${TEST_HUB.csrfToken}`);
      },
    });
    assert.equal(thrown.ok, false);
    assert.doesNotMatch(thrown.detail, new RegExp(TEST_HUB.csrfToken));
    assert.match(thrown.detail, /\[redacted\]/);

    const returned = await reportPendingCompletions({
      stateDir,
      conversationId: conversation,
      ids: ["scrub-job"],
      nowSec: NOW,
      appDataDir,
      resolveTarget: testTarget,
      verifyDelivery: false,
      deliver: async () => ({
        ok: false,
        detail: "x-antigravity-csrf-token: super-secret",
      }),
    });
    assert.equal(returned.ok, false);
    assert.doesNotMatch(returned.detail, /super-secret/);
    assert.match(returned.detail, /\[redacted\]/);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("topic-switch detection uses the interjection watermark and ignores unbatched siblings", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, {
      jobId: "watermark-self",
      conversationId: CONV,
      batchId: "batch-a",
      createdAt: NOW - 100,
    });
    seedJob(stateDir, {
      jobId: "watermark-new",
      conversationId: CONV,
      batchId: "batch-b",
      createdAt: NOW - 50,
    });
    const jobs = readConversationJobs(stateDir, CONV);
    const base = {
      job_id: "watermark-self",
      batch_id: "batch-a",
      created_at: NOW - 30,
      wake_deferred_at: NOW - 20,
    };
    // The latest user turn predates the new batch: no switch.
    assert.equal(
      conversationTopicSwitched(jobs, { ...base, last_user_ts: NOW - 40 }),
      false,
    );
    // The latest user turn predates the deferral but follows the new batch:
    // this is a genuine topic switch.
    assert.equal(
      conversationTopicSwitched(jobs, { ...base, last_user_ts: NOW - 60 }),
      true,
    );

    seedJob(stateDir, {
      jobId: "unbatched-self",
      conversationId: CONV_B,
      batchId: null,
      createdAt: NOW - 100,
    });
    seedJob(stateDir, {
      jobId: "unbatched-other",
      conversationId: CONV_B,
      batchId: null,
      createdAt: NOW - 10,
    });
    const unbatched = readConversationJobs(stateDir, CONV_B);
    assert.equal(
      conversationTopicSwitched(unbatched, {
        job_id: "unbatched-self",
        batch_id: null,
        created_at: NOW - 30,
        wake_deferred_at: NOW - 20,
        last_user_ts: NOW - 60,
      }),
      false,
      "unbatched parallel jobs have no lineage and must not look like a switch",
    );
  } finally {
    cleanup(stateDir);
  }
});

test("claimWakeInflight atomically grants exactly one per-conversation lease", () => {
  const stateDir = tmp();
  const conversation = "99999999-cccc-4ddd-8eee-999999999999";
  try {
    const first = claimWakeInflight(stateDir, conversation, NOW);
    assert.equal(first.claimed, true);
    assert.ok(first.token);
    const second = claimWakeInflight(stateDir, conversation, NOW);
    assert.equal(second.claimed, false);
    assert.equal(second.reason, "busy");
    assert.equal(cancelWakeInflight(stateDir, conversation, first.token), true);
    const third = claimWakeInflight(stateDir, conversation, NOW);
    assert.equal(third.claimed, true, "a released lease can be claimed again");
    cancelWakeInflight(stateDir, conversation, third.token);
  } finally {
    cleanup(stateDir);
  }
});

test("refreshing a pre-held pending item preserves hold and auto-return metadata", () => {
  const stateDir = tmp();
  const conversation = "abcabcab-1212-4343-8545-abcabcabcabc";
  try {
    addItem(stateDir, conversation, {
      id: "held-refresh",
      hold_manual: true,
      hold_reason: "user_held",
      auto_return_at: NOW_MS + 5_000,
      auto_return_retry_after: NOW_MS + 7_000,
      auto_return_attempts: 3,
      last_user_turn_count: 2,
      last_user_ts: NOW - 50,
    });

    // A duplicate deferral arrives with fresh/default auto-return fields.
    const stored = addItem(stateDir, conversation, {
      id: "held-refresh",
      hold_manual: false,
      hold_reason: null,
      auto_return_at: null,
      auto_return_retry_after: null,
      auto_return_attempts: 0,
      last_user_turn_count: null,
      last_user_ts: null,
    });
    assert.equal(stored.hold_manual, true, "a hold must never be cleared");
    assert.equal(stored.hold_reason, "user_held");
    assert.equal(stored.auto_return_at, NOW_MS + 5_000);
    assert.equal(stored.auto_return_retry_after, NOW_MS + 7_000);
    assert.equal(stored.auto_return_attempts, 3);
    assert.equal(stored.last_user_turn_count, 2);
    assert.equal(stored.last_user_ts, NOW - 50);

    const [persisted] = readPendingCompletions(stateDir);
    assert.equal(persisted.hold_manual, true);
    assert.equal(persisted.hold_reason, "user_held");
    assert.equal(persisted.auto_return_at, NOW_MS + 5_000);
  } finally {
    cleanup(stateDir);
  }
});

test("a pending item with no quiet-idle proof stays unconfirmed for the next tick", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "fedcba98-7654-4321-8765-fedcba987654";
  try {
    // The brain is still generating; auto-return must never confirm early.
    writeTranscript(appDataDir, conversation, [1000, 2000], NOW);
    writeIdle(stateDir, conversation, false, NOW);
    addItem(stateDir, conversation, {
      id: "still-busy-job",
      auto_return_at: NOW_MS + 5_000,
      last_user_turn_count: 2,
      last_user_ts: 2000,
    });
    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 0 });
    assert.equal(sends.length, 0);
    assert.ok(
      result.skipped.some((entry) => /conversation busy/.test(entry.reason)),
      JSON.stringify(result.skipped),
    );
    const [item] = readPendingCompletions(stateDir);
    assert.equal(item.id, "still-busy-job");
    assert.equal(item.confirmed_at, null, "a busy conversation must not confirm the card");
    assert.equal(item.confirmed_by, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

function writeOrchestrationMode(
  stateDir: string,
  conversationId: string,
  enabled: boolean,
): void {
  const target = conversationIdlePath(conversationId, stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    JSON.stringify({
      conversation_id: conversationId,
      orchestration_enabled: enabled,
      at: NOW,
    }),
    "utf8",
  );
}

test("completed job is parked in the inbox and never wakes a paused orchestration session", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "0a0a0a0a-1111-4111-8111-aaaaaaaaaaaa";
  try {
    writeOrchestrationMode(stateDir, conversation, false);
    const jobDir = path.join(stateDir, "jobs", "paused-job");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "meta.json"),
      JSON.stringify({
        job_id: "paused-job",
        status: "completed",
        origin_conversation_id: conversation,
        batch_id: "batch-paused",
        task_title: "Paused task",
        exit_code: 0,
        created_at: NOW - 30,
        finished_at: NOW - 5,
        notified_at: null,
        worktree: { branch: "brawn/paused-job" },
      }),
    );
    fs.writeFileSync(path.join(jobDir, "last_message.md"), "implemented cleanly");

    const sends: Array<{ conversationId: string; message: string }> = [];
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      now: () => NOW,
      verifyDelivery: false,
      resolveTarget: testTarget,
      deliver: async (conversationId, message) => {
        sends.push({ conversationId, message });
        return { ok: true, detail: "" };
      },
    });

    assert.equal(sends.length, 0, "a paused session must not receive a wake");
    assert.ok(
      result.skipped.some(
        (entry) =>
          entry.job_id === "paused-job" &&
          /orchestration paused; queued pending/.test(entry.reason),
      ),
      JSON.stringify(result.skipped),
    );
    const items = readPendingCompletions(stateDir);
    assert.equal(items.length, 1);
    assert.equal(items[0].job_id, "paused-job");
    assert.equal(items[0].hold_manual, true);
    assert.equal(items[0].hold_reason, "orchestration_paused");
    assert.equal(items[0].auto_return_at, null);
    assert.equal(pendingCompletionSummary(items, { mode: "auto_after_grace" })[0].auto_return_status, "manual_paused");

    const meta = JSON.parse(fs.readFileSync(path.join(jobDir, "meta.json"), "utf8"));
    assert.equal(meta.notified_at, NOW);
    assert.equal(meta.wake_deferred_at, NOW);
    assert.equal(meta.wake_deferred_reason, "orchestration_paused");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("auto-return is skipped and countdown cleared while orchestration is paused", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "0b0b0b0b-2222-4222-8222-bbbbbbbbbbbb";
  try {
    writeOrchestrationMode(stateDir, conversation, false);
    addItem(stateDir, conversation, {
      id: "paused-auto-job",
      auto_return_at: NOW_MS + 5_000,
    });

    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 0 });
    assert.equal(sends.length, 0, "paused orchestration must not auto-deliver");
    assert.ok(
      result.skipped.some((entry) => entry.reason === "orchestration paused"),
      JSON.stringify(result.skipped),
    );
    const [item] = readPendingCompletions(stateDir);
    assert.equal(item.hold_manual, true);
    assert.equal(item.hold_reason, "orchestration_paused");
    assert.equal(item.auto_return_at, null);
    assert.equal(item.auto_return_retry_after, null);
    assert.equal(item.confirmed_at, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("old idle proof without a post-dispatch user timestamp does not bypass grace on a freshly finished job", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "0c0c0c0c-3333-4333-8333-cccccccccccc";
  try {
    // Only an ancient pre-dispatch user timestamp exists; stop.at is 25s old,
    // but the job finished and was deferred only 1s ago.
    writeTranscript(appDataDir, conversation, [1000], NOW - 25);
    writeIdle(stateDir, conversation, true, NOW - 25);
    seedJob(stateDir, {
      jobId: "fresh-no-interjection-ts",
      conversationId: conversation,
      batchId: "batch-grace",
      createdAt: NOW - 40,
      finishedAt: NOW - 1,
    });
    addItem(stateDir, conversation, {
      id: "fresh-no-interjection-ts",
      batch_id: "batch-grace",
      created_at: NOW - 40,
      wake_deferred_at: NOW - 1,
      last_user_turn_count: 1,
      last_user_ts: 1000,
    });

    const { result, sends } = await run({ stateDir, appDataDir, graceSec: 15 });
    assert.equal(sends.length, 0, "must not bypass grace countdown without a post-dispatch user timestamp");
    assert.ok(result.skipped.some((entry) => /auto-return in /.test(entry.reason)));
    const [item] = readPendingCompletions(stateDir);
    assert.equal(item.auto_return_at, (NOW - 1 + 15) * 1000);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});
