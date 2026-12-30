import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";

import { MAX_WAKE_ATTEMPTS } from "../../src/wake/delivery_state";
import { buildNotification } from "../../src/wake/notification_builder";
import { addPendingCompletion, listPendingCompletions } from "../../src/wake/pending_completions";
import { runNotifierTick, verifyWakeDelivery } from "../../src/wake/tick";
import { AgyHostAdapter } from "../../src/adapters/agy_adapter";
import { GenericHostAdapter } from "../../src/adapters/generic_adapter";
import type { HostAdapter, LsHubInfo } from "../../src/adapters/types";
import { sendWake } from "../../src/adapters/agy/agentapi";
import { conversationTranscriptPath } from "../../src/adapters/agy/conversation_store";
import { mergeConversationState } from "../../src/shared/conversation_state";
import { consumeWakeInflight } from "../../src/shared/panel_session";
import { getJobMeta, jobIdFromDir, upsertJobMeta } from "../../src/shared/state_db";
import { rmWithRetry } from "../../src/shared/utils";

const require = createRequire(import.meta.url);
type DatabaseSyncCtor = typeof import("node:sqlite").DatabaseSync;
let DatabaseSyncCtor: DatabaseSyncCtor | null = null;
try {
  DatabaseSyncCtor = (require("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
} catch {
  DatabaseSyncCtor = null;
}

function openDatabase(dbPath: string) {
  if (!DatabaseSyncCtor) throw new Error("node:sqlite is unavailable");
  return new DatabaseSyncCtor(dbPath);
}

const CONVERSATION = "eeeeeeee-1111-4111-8111-111111111111";

const HUB = {
  httpPort: 6555,
  csrfToken: "runtime-csrf",
  pid: process.pid,
  httpsPort: 6556,
  lsVersion: "2.39.0",
  hubFile: null,
  projectId: null,
  workspace: null,
};

function target() {
  return {
    hub: HUB,
    hubs: [HUB],
    target: HUB,
    reason: "origin_ls" as const,
    ownerPid: HUB.pid,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };
}

function tmp(prefix = "brawn-delivery-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
}

function createConversationDb(appDataDir: string): string {
  const dir = path.join(appDataDir, "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, `${CONVERSATION}.db`);
  const db = openDatabase(dbPath);
  try {
    db.exec("CREATE TABLE steps (idx integer, step_payload blob, PRIMARY KEY (idx))");
    db.exec("INSERT INTO steps (idx, step_payload) VALUES (0, 'baseline')");
  } finally {
    db.close();
  }
  return dbPath;
}

function appendStep(dbPath: string, marker: string): void {
  const db = openDatabase(dbPath);
  try {
    const row = db.prepare("SELECT MAX(idx) AS m FROM steps").get() as
      | { m?: number | null }
      | undefined;
    const next = (row?.m ?? -1) + 1;
    db.prepare("INSERT INTO steps (idx, step_payload) VALUES (?, ?)").run(
      next,
      marker,
    );
  } finally {
    db.close();
  }
}

function writeJob(
  stateDir: string,
  options: { jobId?: string; notifiedAt?: number | null; withOrigin?: boolean } = {},
): { jobDir: string; metaPath: string } {
  const jobId = options.jobId ?? "codex-delivery-0001";
  const jobDir = path.join(stateDir, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const metaPath = path.join(jobDir, "meta.json");
  upsertJobMeta(stateDir, jobId, {
    job_id: jobId,
    status: "completed",
    exit_code: 0,
    task_title: "delivery probe",
    origin_conversation_id: CONVERSATION,
    origin_ls: options.withOrigin === false
      ? null
      : {
          pid: HUB.pid,
          http_port: HUB.httpPort,
          https_port: HUB.httpsPort,
          hub_file: null,
          ls_version: HUB.lsVersion,
          project_id: null,
          workspace: null,
          captured_at: 1000,
        },
    notified_at: options.notifiedAt ?? null,
    finished_at: 1000,
  });
  return { jobDir, metaPath };
}

function readMeta(metaPath: string): Record<string, any> {
  const { stateDir, jobId } = jobIdFromDir(path.dirname(metaPath));
  return getJobMeta(stateDir, jobId) ?? {};
}

test.skipIf(!DatabaseSyncCtor)("verified step advancement marks notified and records the target hub", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    const dbPath = createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    let deliveredToken = "";
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      verifyTimeoutMs: 80,
      verifyPollMs: 5,
      deliver: async (_conversation, message, hub, token) => {
        assert.equal(hub?.httpPort, HUB.httpPort);
        deliveredToken = String(token);
        assert.ok(message.includes(`wake:${token}`));
        appendStep(dbPath, `wake landed ${token}`);
        return { ok: true, detail: "" };
      },
    });
    assert.equal(result.sent.length, 1);
    assert.equal(result.sent[0].verification, "step_head_advanced");
    assert.ok(deliveredToken.startsWith("brw-"));
    const meta = readMeta(metaPath);
    assert.ok(typeof meta.notified_at === "number");
    assert.equal(meta.wake_delivery.verified, true);
    assert.equal(meta.wake_delivery.target_hub?.http_port, HUB.httpPort);
    assert.equal(meta.wake_delivery.resolution_reason, "origin_ls");
    assert.equal(meta.wake_delivery.attempts, 1);
    assert.ok(!JSON.stringify(meta).includes("runtime-csrf"));
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test.skipIf(!DatabaseSyncCtor)("exit 0 without a step advance never marks notified and backs off", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    let deliveries = 0;
    const first = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      verifyTimeoutMs: 30,
      verifyPollMs: 5,
      deliver: async () => {
        deliveries += 1;
        return { ok: true, detail: "accepted but queued" };
      },
    });
    assert.equal(deliveries, 1);
    assert.equal(first.sent.length, 0);
    assert.ok(first.skipped.some((item) => /unverified/.test(item.reason)));
    let meta = readMeta(metaPath);
    assert.equal(meta.notified_at, null);
    assert.equal(meta.wake_delivery.verified, false);
    assert.equal(meta.wake_delivery.attempts, 1);
    assert.ok(meta.wake_delivery.next_retry_at > 0);

    // A second immediate tick is held by the bounded backoff.
    const held = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      verifyTimeoutMs: 30,
      verifyPollMs: 5,
      now: () => Date.now() / 1000,
      deliver: async () => {
        deliveries += 1;
        return { ok: true, detail: "" };
      },
    });
    assert.equal(deliveries, 1);
    assert.ok(held.skipped.some((item) => /backoff/.test(item.reason)));

    // After the backoff expires a verified retry succeeds.
    const dbPath = path.join(appDataDir, "conversations", `${CONVERSATION}.db`);
    const retried = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      verifyTimeoutMs: 80,
      verifyPollMs: 5,
      now: () => Date.now() / 1000 + 3600,
      deliver: async (_conversation, _message, _hub, token) => {
        deliveries += 1;
        appendStep(dbPath, `retry ${token}`);
        return { ok: true, detail: "" };
      },
    });
    assert.equal(retried.sent.length, 1);
    meta = readMeta(metaPath);
    assert.equal(meta.wake_delivery.verified, true);
    assert.equal(meta.wake_delivery.attempts, 2);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test.skipIf(!DatabaseSyncCtor)("a correlation marker in the transcript also verifies delivery", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    const transcript = conversationTranscriptPath(CONVERSATION, appDataDir);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, "");
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      verifyTimeoutMs: 80,
      verifyPollMs: 5,
      idleGraceSec: 0,
      deliver: async (_conversation, message, _hub, token) => {
        assert.ok(message.includes(String(token)));
        fs.appendFileSync(
          transcript,
          `${JSON.stringify({ type: "USER_INPUT", content: message })}\n`,
        );
        return { ok: true, detail: "" };
      },
    });
    assert.equal(result.sent.length, 1);
    assert.equal(result.sent[0].verification, "marker_observed");
    assert.ok(typeof readMeta(metaPath).notified_at === "number");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test.skipIf(!DatabaseSyncCtor)("missing owner hub queues pending without delivering or notifying", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    let deliveries = 0;
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: () => ({
        hub: null,
        hubs: [],
        target: null,
        reason: "ambiguous" as const,
        ownerPid: null,
        lockedByLiveHub: false,
        liveHubCount: 2,
        detail: "two windows",
      }),
      deliver: async () => {
        deliveries += 1;
        return { ok: true, detail: "" };
      },
    });
    assert.equal(deliveries, 0);
    assert.equal(result.sent.length, 0);
    assert.ok(result.skipped.some((item) => /queued pending/.test(item.reason)));
    const meta = readMeta(metaPath);
    assert.equal(meta.notified_at, null);
    assert.equal(meta.wake_delivery.verified, false);
    assert.equal(meta.wake_delivery.resolution_reason, "ambiguous");
    assert.match(String(meta.wake_delivery.last_error), /ambiguous/);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("wake message carries a compact correlation token without bloating", () => {
  const message = buildNotification(
    [
      {
        job_id: "codex-token-1",
        status: "completed",
        task_title: "t",
        exit_code: 0,
        summary: null,
        worktree_branch: null,
        batch_id: null,
        origin_conversation_id: CONVERSATION,
        notified_at: null,
      },
    ],
    { maxChars: 500, wakeToken: "gmw-deadbeef" },
  );
  assert.ok(message.includes("[wake:gmw-deadbeef]"));
  assert.ok(message.length <= 500);
});

test.skipIf(!DatabaseSyncCtor)("retry delay is at least the inflight TTL and clears the inflight token", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    const now = 100_000;
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      now: () => now,
      verifyTimeoutMs: 20,
      verifyPollMs: 5,
      deliver: async () => ({ ok: true, detail: "" }),
    });
    assert.equal(result.sent.length, 0);
    const meta = readMeta(metaPath);
    assert.ok(meta.wake_delivery.next_retry_at - now >= 35);
    assert.equal(consumeWakeInflight(stateDir, CONVERSATION), false);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test.skipIf(!DatabaseSyncCtor)("a late-arriving previous wake is recovered instead of duplicated", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    const dbPath = createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    let deliveries = 0;
    await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      verifyTimeoutMs: 25,
      verifyPollMs: 5,
      deliver: async (_conversation, _message, _hub, token) => {
        deliveries += 1;
        // The wake lands after the first verification window closed.
        setTimeout(() => appendStep(dbPath, `late ${token}`), 80);
        return { ok: true, detail: "" };
      },
    });
    let meta = readMeta(metaPath);
    assert.equal(meta.notified_at, null);
    assert.equal(meta.wake_delivery.verified, false);
    const nonce = meta.wake_delivery.last_wake_nonce;
    assert.ok(nonce);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const second = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      now: () => Date.now() / 1000 + 60,
      verifyTimeoutMs: 25,
      verifyPollMs: 5,
      deliver: async () => {
        deliveries += 1;
        return { ok: true, detail: "" };
      },
    });
    assert.equal(deliveries, 1, "the recovered wake must not be injected again");
    assert.equal(second.sent.length, 1);
    assert.equal(second.sent[0].verification, "late_marker_confirmed");
    meta = readMeta(metaPath);
    assert.ok(typeof meta.notified_at === "number");
    assert.equal(meta.wake_delivery.verified, true);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test.skipIf(!DatabaseSyncCtor)("permanent failures stop at MAX_WAKE_ATTEMPTS", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    const meta = readMeta(metaPath);
    meta.wake_delivery = {
      attempts: MAX_WAKE_ATTEMPTS,
      verified: false,
      next_retry_at: 0,
      last_wake_nonce: "gmw-never",
      last_error: "still failing",
    };
    upsertJobMeta(stateDir, String(meta.job_id), meta);
    let deliveries = 0;
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      deliver: async () => {
        deliveries += 1;
        return { ok: true, detail: "" };
      },
    });
    assert.equal(deliveries, 0);
    assert.ok(result.skipped.some((item) => /max wake attempts/.test(item.reason)));
    const updated = readMeta(metaPath);
    assert.equal(updated.notified_at, null);
    assert.equal(updated.wake_delivery.exhausted, true);
    assert.equal(updated.wake_delivery.next_retry_at, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("independent conversations are verified concurrently", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    const a = "aaaaaaaa-1111-4111-8111-111111111111";
    const b = "bbbbbbbb-2222-4222-8222-222222222222";
    const write = (jobId: string, conversation: string) => {
      const jobDir = path.join(stateDir, "jobs", jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      upsertJobMeta(stateDir, jobId, {
        job_id: jobId,
        status: "completed",
        exit_code: 0,
        origin_conversation_id: conversation,
        notified_at: null,
        finished_at: 1000,
      });
    };
    write("a", a);
    write("b", b);
    let active = 0;
    let maxActive = 0;
    const result = await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      idleGraceSec: 0,
      verifyDelivery: false,
      deliver: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active -= 1;
        return { ok: true, detail: "" };
      },
    });
    assert.equal(result.sent.length, 2);
    assert.equal(maxActive, 2, "independent conversations must overlap");
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test.skipIf(!DatabaseSyncCtor)("CSRF tokens are scrubbed from persisted errors and logs", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const logs: string[] = [];
  try {
    createConversationDb(appDataDir);
    const { metaPath } = writeJob(stateDir);
    await runNotifierTick({
      stateDir,
      appDataDir,
      resolveTarget: target,
      deliver: async () => ({
        ok: false,
        detail: `request failed: x-antigravity-csrf-token: ${HUB.csrfToken}`,
      }),
      log: (line) => logs.push(line),
    });
    const serialized = JSON.stringify(readMeta(metaPath));
    assert.ok(!serialized.includes(HUB.csrfToken));
    assert.ok(!logs.join("\n").includes(HUB.csrfToken));
    assert.match(String(readMeta(metaPath).wake_delivery.last_error), /\[redacted\]/);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("sendWake redacts a child process echoing the CSRF token", async () => {
  const fake = new EventEmitter() as Record<string, any>;
  fake.stdout = new EventEmitter();
  fake.stderr = new EventEmitter();
  fake.kill = () => undefined;
  const result = await sendWake(CONVERSATION, "hello", {
    hub: { httpPort: 6555, csrfToken: "super-secret-csrf" },
    spawnImpl: (() => {
      process.nextTick(() => {
        fake.stderr.emit(
          "data",
          "connect failed ANTIGRAVITY_CSRF_TOKEN=super-secret-csrf csrf-token: super-secret-csrf",
        );
        fake.emit("close", 0);
      });
      return fake;
    }) as any,
  });
  assert.equal(result.ok, true);
  assert.ok(!result.detail.includes("super-secret-csrf"));
  assert.match(result.detail, /\[redacted\]/);
});

test("verifyWakeDelivery awaits async readMarker and rejects Promise.resolve(false)", async () => {
  const baseline = {
    conversationId: CONVERSATION,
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
  const miss = await verifyWakeDelivery({
    conversationId: CONVERSATION,
    wakeToken: "brw-async-false",
    baseline,
    hostDataDir: "",
    adapter: new GenericHostAdapter(),
    timeoutMs: 10,
    pollMs: 5,
    readMarker: async () => false,
  });
  assert.equal(miss.verified, false);

  const hit = await verifyWakeDelivery({
    conversationId: CONVERSATION,
    wakeToken: "brw-async-true",
    baseline,
    hostDataDir: "",
    adapter: new GenericHostAdapter(),
    timeoutMs: 10,
    pollMs: 5,
    readMarker: async () => true,
  });
  assert.equal(hit.verified, true);
  assert.equal(hit.reason, "marker_observed");
});

test("runNotifierTick skips AGY transcript reads under GenericHostAdapter or BRAWN_HOST=generic", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    // Seed an AGY transcript that already contains [Brawn] <job_id>; under AGY this would mark notified.
    const jobId = "job-generic-skip";
    const { metaPath } = writeJob(stateDir, { jobId });
    const transcript = conversationTranscriptPath(CONVERSATION, appDataDir);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `[Brawn] ${jobId} 完成\n`, "utf8");

    const res = await runNotifierTick({
      stateDir,
      appDataDir,
      env: { BRAWN_HOST: "generic" },
    });
    assert.equal(res.sent.length, 0);
    assert.equal(res.skipped[0]?.reason, "host does not support native wake");
    assert.equal(readMeta(metaPath).notified_at, null);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("AGY adapter wakes via sendWakeToHub with resolved hub and respects missing hub", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  const daemonDir = path.join(appDataDir, "daemon");
  try {
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, "hub_6111.json"),
      JSON.stringify({ pid: process.pid, httpPort: 6111, csrfToken: "csrf-1", lsVersion: "2.39.0" }),
    );
    fs.writeFileSync(
      path.join(daemonDir, "hub_6222.json"),
      JSON.stringify({ pid: process.pid + 1, httpPort: 6222, csrfToken: "csrf-2", lsVersion: "2.39.0" }),
    );
    const { metaPath } = writeJob(stateDir, { jobId: "agy-hub-routing-1", withOrigin: false });

    const sendWakeMessageCalls: unknown[] = [];
    const sendWakeToHubCalls: Array<{ conversationId: string; hub: LsHubInfo | null | undefined }> = [];
    const adapter = new AgyHostAdapter({ stateDir, env: {} });
    adapter.sendWakeMessage = async (opts) => {
      sendWakeMessageCalls.push(opts);
      return { ok: true, via: "agentapi" };
    };
    adapter.sendWakeToHub = async (conversationId, _message, opts) => {
      sendWakeToHubCalls.push({ conversationId, hub: opts?.hub as LsHubInfo | null | undefined });
      return { ok: true, detail: "" };
    };

    // 1) Ambiguous multi-hub without host env must NOT bypass resolution via sendWakeMessage.
    const ambiguous = await runNotifierTick({
      stateDir,
      appDataDir,
      daemonDir,
      adapter,
      env: {},
      verifyDelivery: false,
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
      now: () => 10_000,
    });
    assert.equal(ambiguous.sent.length, 0);
    assert.equal(sendWakeMessageCalls.length, 0);
    assert.equal(sendWakeToHubCalls.length, 0);
    assert.ok(ambiguous.skipped.some((item) => /queued pending: ambiguous/.test(item.reason)));

    // 2) With host env pointing to hub 6222, resolves via host_ls and delivers via sendWakeToHub with hub 6222.
    const routed = await runNotifierTick({
      stateDir,
      appDataDir,
      daemonDir,
      adapter,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6222" },
      verifyDelivery: false,
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
      now: () => 10_500,
    });
    assert.equal(routed.sent.length, 1);
    assert.equal(sendWakeMessageCalls.length, 0);
    assert.equal(sendWakeToHubCalls.length, 1);
    assert.equal(sendWakeToHubCalls[0]?.hub?.httpPort, 6222);
    assert.equal(readMeta(metaPath).wake_delivery?.resolution_reason, "host_ls");
    assert.equal(readMeta(metaPath).wake_delivery?.target_hub?.http_port, 6222);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("non-AGY native-wake adapter continues to deliver via sendWakeMessage", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    writeJob(stateDir, { jobId: "custom-native-1", withOrigin: false });
    const sentViaAdapter: string[] = [];
    const customAdapter: HostAdapter = {
      name: "custom-host",
      capabilities: {
        supportsSidecar: false,
        supportsNativeWake: true,
        supportsContextTelemetry: false,
        supportsSidebarTitle: false,
        supportsHookInjection: false,
      },
      isAvailable: () => true,
      sendWakeMessage: async (opts) => {
        sentViaAdapter.push(opts.conversationId);
        return { ok: true, via: "custom" };
      },
      updateSidebarTitle: async () => {},
      getBrainState: async () => null,
      handleHookEvent: async () => {},
      dispose: () => {},
    };
    const res = await runNotifierTick({
      stateDir,
      appDataDir,
      adapter: customAdapter,
    });
    assert.equal(res.sent.length, 1);
    assert.deepEqual(sentViaAdapter, [CONVERSATION]);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("cold-start gate reconciles orphans immediately while deferring wakes until MCP settle or grace expiry", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    const startedAt = 1_700_000_000;
    const jobId = "cold-start-orphan";
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      executor: "codex",
      status: "running",
      pid: 999999,
      created_at: startedAt - 120,
      origin_conversation_id: CONVERSATION,
      notified_at: null,
    });

    let mcpReadyAt: number | null = null;
    let deliveries = 0;
    const tickAt = (nowSec: number) =>
      runNotifierTick({
        stateDir,
        appDataDir,
        resolveTarget: target,
        verifyDelivery: false,
        daemonStartedAtSec: startedAt,
        startupGraceSec: 15,
        mcpSettleSec: 3,
        getMcpReadyAtSec: () => mcpReadyAt,
        now: () => nowSec,
        verifyIdentity: () => "dead",
        deliver: async () => {
          deliveries += 1;
          return { ok: true, detail: "" };
        },
      });

    // Tick 0: orphan is reconciled immediately, but wake is gated cleanly without incrementing attempts.
    const gated = await tickAt(startedAt + 1);
    assert.equal(readMeta(path.join(jobDir, "meta.json")).status, "interrupted");
    assert.equal(readMeta(path.join(jobDir, "meta.json")).notified_at, null);
    assert.equal(readMeta(path.join(jobDir, "meta.json")).wake_delivery, undefined);
    assert.equal(deliveries, 0);
    assert.equal(gated.sent.length, 0);
    assert.ok(gated.skipped.some((item) => /cold-start gate: waiting for MCP ready/.test(item.reason)));

    // MCP signals ready at t+2; still gated during 3s settle window (t+4 < t+5).
    mcpReadyAt = startedAt + 2;
    const settling = await tickAt(startedAt + 4);
    assert.equal(deliveries, 0);
    assert.equal(readMeta(path.join(jobDir, "meta.json")).wake_delivery, undefined);
    assert.ok(settling.skipped.some((item) => /cold-start gate: waiting for MCP settle/.test(item.reason)));

    // Once settle window elapses (t+5 >= t+2+3), wake delivers cleanly.
    const unlocked = await tickAt(startedAt + 5);
    assert.equal(deliveries, 1);
    assert.equal(unlocked.sent.length, 1);
    assert.ok(typeof readMeta(path.join(jobDir, "meta.json")).notified_at === "number");

    // Verify bounded fallback grace unlocks even if MCP never signals ready.
    const job2 = writeJob(stateDir, { jobId: "cold-start-fallback" });
    mcpReadyAt = null;
    const stillGated = await tickAt(startedAt + 14);
    assert.equal(stillGated.sent.length, 0);
    assert.equal(readMeta(job2.metaPath).wake_delivery, undefined);

    const expired = await tickAt(startedAt + 15);
    assert.equal(expired.sent.length, 1);
    assert.equal(deliveries, 2);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});

test("cold-start gate holds pending completions from auto-return until readiness lifts", async () => {
  const stateDir = tmp();
  const appDataDir = tmp();
  try {
    const startedAt = 1_700_000_000;
    const transcript = conversationTranscriptPath(CONVERSATION, appDataDir);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: startedAt - 120, content: "hi" })}\n`,
      "utf8",
    );
    fs.utimesSync(transcript, startedAt - 60, startedAt - 60);
    mergeConversationState(CONVERSATION, stateDir, {
      conversation_id: CONVERSATION,
      fully_idle: true,
      at: startedAt - 50,
    });
    addPendingCompletion(stateDir, {
      id: "pending-cold-start-1",
      job_id: "pending-cold-start-1",
      conversation_id: CONVERSATION,
      batch_id: null,
      task_title: "Deferred task",
      status: "completed",
      summary: "Done before reboot",
      message: "[Brawn] Deferred task 完成",
      created_at: startedAt - 100,
      wake_deferred_at: startedAt - 90,
      wake_deferred_reason: "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: false,
      last_user_turn_count: 1,
      last_user_ts: startedAt - 120,
    });

    let mcpReadyAt: number | null = null;
    let deliveries = 0;
    const tickAt = (nowSec: number) =>
      runNotifierTick({
        stateDir,
        appDataDir,
        resolveTarget: target,
        verifyDelivery: false,
        interjectedWakeMode: "auto_after_grace",
        interjectedWakeGraceSec: 0,
        brainRpcResult: false,
        daemonStartedAtSec: startedAt,
        startupGraceSec: 15,
        mcpSettleSec: 3,
        getMcpReadyAtSec: () => mcpReadyAt,
        now: () => nowSec,
        deliver: async () => {
          deliveries += 1;
          return { ok: true, detail: "" };
        },
      });

    // While cold-start gated, auto-return must NOT deliver pending completions and must populate auto_return summary.
    const gated = await tickAt(startedAt + 1);
    assert.equal(deliveries, 0);
    assert.ok(gated.auto_return, "gated tick must still include a well-formed auto_return summary");
    assert.deepEqual(gated.auto_return.reported, []);
    assert.equal(gated.auto_return.skipped.length, 1);
    assert.equal(gated.auto_return.skipped[0]?.conversation_id, CONVERSATION);
    assert.deepEqual(gated.auto_return.skipped[0]?.ids, ["pending-cold-start-1"]);
    assert.match(gated.auto_return.skipped[0]?.reason ?? "", /cold-start gate/);
    assert.equal(listPendingCompletions(stateDir, CONVERSATION).length, 1);

    // Once MCP signals ready and settles, auto-return delivers and confirms the pending completion.
    mcpReadyAt = startedAt + 2;
    const unlocked = await tickAt(startedAt + 5);
    assert.equal(deliveries, 1);
    assert.equal(unlocked.auto_return?.reported.length, 1);
    assert.deepEqual(unlocked.auto_return?.reported[0]?.ids, ["pending-cold-start-1"]);
    assert.equal(listPendingCompletions(stateDir, CONVERSATION).length, 0);
  } finally {
    cleanup(stateDir, appDataDir);
  }
});
