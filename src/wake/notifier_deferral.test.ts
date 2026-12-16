import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as notifier from "./notifier";
import * as pending from "./pending_completions";
import { clearWakeAnchorCache } from "../adapters/agy/wake_anchor";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-wake-debounce-"));
}

const CONVERSATION = "a1b2c3d4-1111-4222-8333-444455556666";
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

function writeTranscript(
  appDataDir: string,
  conversation: string,
  userTimestamps: number[],
): string {
  const target = notifier.conversationTranscriptPath(conversation, appDataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${userTimestamps
      .map((stamp, index) =>
        JSON.stringify({
          step_index: index,
          type: "USER_INPUT",
          created_at: stamp,
          content: "user message",
        }),
      )
      .join("\n")}\n`,
    "utf8",
  );
  const old = Math.floor(Date.now() / 1000) - 600;
  fs.utimesSync(target, old, old);
  clearWakeAnchorCache();
  return target;
}

function writeIdleState(
  stateDir: string,
  conversation: string,
  idle: boolean,
  at: number,
): void {
  const target = path.join(stateDir, "conversation_state", `${conversation}.json`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    JSON.stringify({ fully_idle: idle, at }),
    "utf8",
  );
}

interface JobOpts {
  jobId: string;
  status?: string;
  batchId?: string | null;
  title?: string;
  wakeAnchor?: Record<string, any> | null;
}

function writeJob(stateDir: string, opts: JobOpts): string {
  const jobDir = path.join(stateDir, "jobs", opts.jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify(
      {
        job_id: opts.jobId,
        status: opts.status ?? "completed",
        task_title: opts.title ?? opts.jobId,
        batch_id: opts.batchId ?? null,
        exit_code: (opts.status ?? "completed") === "completed" ? 0 : 1,
        pid: process.pid,
        origin_conversation_id: CONVERSATION,
        created_at: 1_700_000_000,
        finished_at: 1_700_000_100,
        notified_at: null,
        wake_anchor: opts.wakeAnchor ?? null,
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(path.join(jobDir, "last_message.md"), `${opts.jobId} done`, "utf8");
  return jobDir;
}

function readMeta(jobDir: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(jobDir, "meta.json"), "utf8"));
}

async function tick(
  stateDir: string,
  appDataDir: string,
  nowSec: number,
  sends: string[],
  extra: Record<string, unknown> = {},
): Promise<notifier.NotifierTickResult> {
  return notifier.runNotifierTick({
    stateDir,
    appDataDir,
    now: () => nowSec,
    idleGraceSec: 0,
    idleDebounceSec: 5,
    verifyDelivery: false,
    resolveTarget: testTarget,
    deliver: async (_to, message) => {
      sends.push(message);
      return { ok: true, detail: "" };
    },
    ...extra,
  });
}

test("mid-flight user chat waits for idle, debounces, then wakes with a continuity note", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_000_200;
    writeTranscript(appDataDir, CONVERSATION, [1_000, 2_000]);
    const jobDir = writeJob(stateDir, {
      jobId: "debounce-completed",
      status: "completed",
      wakeAnchor: { user_turns: 1, last_user_ts: 1000, step_count: 1, captured_at: 1000 },
    });

    // The brain is still generating: never interrupt.
    writeIdleState(stateDir, CONVERSATION, false, now);
    const sends: string[] = [];
    const busy = await tick(stateDir, appDataDir, now, sends, { idleGraceSec: 8 });
    assert.equal(sends.length, 0);
    assert.ok(
      busy.skipped.some((item) => /conversation busy/.test(item.reason)),
      JSON.stringify(busy.skipped),
    );

    // Back to IDLE: the quiet window starts but does not deliver yet.
    writeIdleState(stateDir, CONVERSATION, true, now);
    const started = await tick(stateDir, appDataDir, now, sends, { idleGraceSec: 8 });
    assert.equal(sends.length, 0);
    assert.ok(
      started.skipped.some((item) => /quiet-idle debounce started/.test(item.reason)),
    );
    assert.equal(readMeta(jobDir).wake_idle_since, now);

    // Still inside the 5s window.
    const early = await tick(stateDir, appDataDir, now + 2, sends, { idleGraceSec: 8 });
    assert.equal(sends.length, 0);
    assert.ok(early.skipped.some((item) => /quiet-idle debounce/.test(item.reason)));

    // Quiet window elapsed -> a normal wake with a continuity reminder.
    const delivered = await tick(stateDir, appDataDir, now + 6, sends, { idleGraceSec: 8 });
    assert.equal(sends.length, 1, "the wake must not be swallowed permanently");
    assert.equal(delivered.sent.length, 1);
    assert.match(sends[0], /debounce-completed/);
    assert.match(sends[0], /聊过别的话题/);
    assert.equal(typeof readMeta(jobDir).notified_at, "number");
    assert.equal(pending.readPendingCompletions(stateDir).length, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test("a new user turn during the quiet window resets the debounce", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_000_300;
    writeTranscript(appDataDir, CONVERSATION, [1_000, 2_000]);
    const jobDir = writeJob(stateDir, {
      jobId: "debounce-reset",
      wakeAnchor: { user_turns: 1, last_user_ts: 1000, step_count: 1, captured_at: 1000 },
    });
    writeIdleState(stateDir, CONVERSATION, true, now);
    const sends: string[] = [];
    await tick(stateDir, appDataDir, now, sends);
    assert.equal(readMeta(jobDir).wake_idle_since, now);

    // The user speaks again while the completion waits.
    writeTranscript(appDataDir, CONVERSATION, [1_000, 2_000, 3_000]);
    writeIdleState(stateDir, CONVERSATION, true, now + 3);
    const reset = await tick(stateDir, appDataDir, now + 3, sends);
    assert.equal(sends.length, 0);
    assert.ok(
      reset.skipped.some((item) => /quiet-idle debounce started/.test(item.reason)),
    );
    assert.equal(readMeta(jobDir).wake_idle_since, now + 3);

    // Even past the original window, the reset window must still hold.
    const early = await tick(stateDir, appDataDir, now + 6, sends);
    assert.equal(sends.length, 0);
    assert.ok(early.skipped.some((item) => /quiet-idle debounce/.test(item.reason)));

    const delivered = await tick(stateDir, appDataDir, now + 9, sends);
    assert.equal(sends.length, 1);
    assert.match(sends[0], /聊过别的话题/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test("a same-batch normal completion waits for running siblings before one consolidated wake", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_000_400;
    writeTranscript(appDataDir, CONVERSATION, [1_000]);
    writeIdleState(stateDir, CONVERSATION, true, now);
    writeJob(stateDir, { jobId: "batch-done", batchId: "batch-1" });
    writeJob(stateDir, { jobId: "batch-running", status: "running", batchId: "batch-1" });
    const sends: string[] = [];

    const waiting = await tick(stateDir, appDataDir, now, sends, { idleDebounceSec: 0 });
    assert.equal(waiting.sent.length, 0);
    assert.ok(
      waiting.skipped.some((item) => /waiting for batch siblings/.test(item.reason)),
    );

    // The sibling finishes in the same tick -> one consolidated message.
    const metaPath = path.join(stateDir, "jobs", "batch-running", "meta.json");
    const running = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    running.status = "completed";
    running.exit_code = 0;
    fs.writeFileSync(metaPath, JSON.stringify(running), "utf8");
    const settled = await tick(stateDir, appDataDir, now + 1, sends, { idleDebounceSec: 0 });
    assert.equal(settled.sent.length, 1);
    assert.equal(sends.length, 1);
    assert.deepEqual(settled.sent[0].job_ids.sort(), ["batch-done", "batch-running"]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test("a same-batch failure wakes promptly without waiting for running siblings", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_000_500;
    writeTranscript(appDataDir, CONVERSATION, [1_000]);
    writeIdleState(stateDir, CONVERSATION, true, now);
    writeJob(stateDir, { jobId: "batch-failed", status: "failed", batchId: "batch-2" });
    writeJob(stateDir, { jobId: "batch-still-running", status: "running", batchId: "batch-2" });
    const sends: string[] = [];
    const result = await tick(stateDir, appDataDir, now, sends, { idleDebounceSec: 0 });
    assert.equal(result.sent.length, 1);
    assert.deepEqual(result.sent[0].job_ids, ["batch-failed"]);
    assert.equal(sends.length, 1);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test("canceled tasks stay silent: no wake and no pending inbox entry", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_000_600;
    writeTranscript(appDataDir, CONVERSATION, [1_000, 2_000]);
    writeIdleState(stateDir, CONVERSATION, true, now);
    writeJob(stateDir, {
      jobId: "canceled-job",
      status: "canceled",
      wakeAnchor: { user_turns: 1, last_user_ts: 1000, step_count: 1, captured_at: 1000 },
    });
    const sends: string[] = [];
    const result = await tick(stateDir, appDataDir, now, sends);
    assert.equal(sends.length, 0);
    assert.equal(result.sent.length, 0);
    assert.ok(result.skipped.some((item) => /canceled task is silent/.test(item.reason)));
    assert.equal(pending.readPendingCompletions(stateDir).length, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test("a stale queued sibling stops blocking a completed batch wake", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_001_000;
    writeTranscript(appDataDir, CONVERSATION, [1_000]);
    writeIdleState(stateDir, CONVERSATION, true, now);
    writeJob(stateDir, { jobId: "batch-ready", batchId: "batch-stale" });
    writeJob(stateDir, {
      jobId: "batch-stuck",
      status: "queued",
      batchId: "batch-stale",
    });
    const sends: string[] = [];
    const result = await tick(stateDir, appDataDir, now, sends);
    assert.equal(result.sent.length, 1, "a stuck sibling must not block forever");
    assert.deepEqual(result.sent[0].job_ids, ["batch-ready"]);
    assert.equal(sends.length, 1);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test("an unreadable wake anchor fails safe instead of delivering mid-turn", async () => {
  const stateDir = tmpRoot();
  const appDataDir = tmpRoot();
  try {
    const now = 1_700_001_100;
    writeIdleState(stateDir, CONVERSATION, true, now);
    writeJob(stateDir, {
      jobId: "anchor-unreadable",
      wakeAnchor: { user_turns: 1, last_user_ts: 1000, step_count: 1, captured_at: 1000 },
    });
    const sends: string[] = [];
    const result = await tick(stateDir, appDataDir, now, sends);
    assert.equal(sends.length, 0);
    assert.ok(
      result.skipped.some((item) => /wake anchor unavailable/.test(item.reason)),
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});
