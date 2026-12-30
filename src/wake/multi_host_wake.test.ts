import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";

import { createDefaultHostRegistry } from "../adapters";
import type { HubTargetResolution } from "../adapters/types";
import { closeStateDb, getJobMeta, upsertJobMeta } from "../shared/state_db";
import { listPendingCompletions } from "./pending_completions";
import { runAutoReturnTick, runNotifierTick } from "./tick";
import { rmWithRetry } from "../shared/utils";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    closeStateDb(dir);
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-wake-multihost-"));
  cleanupDirs.push(dir);
  return dir;
}

test("per-host wake routing wakes AGY conversations while Codex skips AGY LS hub with native_wake_unsupported", async () => {
  const root = tmp();
  const stateDir = path.join(root, "state");
  const appDataDir = path.join(root, "antigravity");
  fs.mkdirSync(path.join(stateDir, "jobs", "agy-job-1"), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "jobs", "codex-job-1"), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, "brain"), { recursive: true });

  const nowSec = 1_700_000_500;
  const agyConv = "11111111-aaaa-4aaa-8aaa-111111111111";
  const codexConv = "22222222-bbbb-4bbb-8bbb-222222222222";

  upsertJobMeta(stateDir, "agy-job-1", {
    job_id: "agy-job-1",
    status: "completed",
    exit_code: 0,
    task_title: "AGY feature",
    origin_conversation_id: agyConv,
    origin_host: "agy",
    created_at: nowSec - 30,
    finished_at: nowSec - 5,
  });
  upsertJobMeta(stateDir, "codex-job-1", {
    job_id: "codex-job-1",
    status: "completed",
    exit_code: 0,
    task_title: "Codex feature",
    origin_conversation_id: codexConv,
    origin_host: "codex",
    created_at: nowSec - 30,
    finished_at: nowSec - 5,
  });

  const registry = createDefaultHostRegistry({ host: "agy", env: {}, stateDir });
  const resolvedHubConvs: string[] = [];
  const deliveredConvs: string[] = [];

  const fakeHub = {
    httpPort: 45123,
    csrfToken: "csrf-test",
    pid: 1234,
    httpsPort: null,
    lsVersion: "1.0",
    hubFile: null,
    projectId: null,
    workspace: null,
  };
  const fakeResolution: HubTargetResolution = {
    hub: fakeHub,
    hubs: [fakeHub],
    target: fakeHub,
    reason: "single_live",
    ownerPid: null,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };

  const tick = await runNotifierTick({
    stateDir,
    appDataDir,
    adapter: registry.resolve("agy"),
    registry,
    idleGraceSec: 0,
    verifyDelivery: false,
    now: () => nowSec,
    resolveTarget: (conversationId) => {
      resolvedHubConvs.push(conversationId);
      return fakeResolution;
    },
    deliver: async (conversationId) => {
      deliveredConvs.push(conversationId);
      return { ok: true, detail: "delivered" };
    },
  });

  // AGY conversation woke cleanly via LS hub.
  assert.deepEqual(resolvedHubConvs, [agyConv]);
  assert.deepEqual(deliveredConvs, [agyConv]);
  assert.equal(tick.sent.length, 1);
  assert.equal(tick.sent[0].conversation_id, agyConv);

  // Codex conversation skipped AGY LS hub completely and recorded a pending completion.
  assert.ok(
    tick.skipped.some(
      (item) => item.job_id === "codex-job-1" && item.reason === "native_wake_unsupported",
    ),
    JSON.stringify(tick.skipped),
  );
  const codexPending = listPendingCompletions(stateDir, codexConv);
  assert.equal(codexPending.length, 1);
  assert.equal(codexPending[0].job_id, "codex-job-1");
  assert.equal(codexPending[0].wake_deferred_reason, "native_wake_unsupported");
  const codexMeta = getJobMeta(stateDir, "codex-job-1");
  assert.equal(codexMeta?.wake_deferred_reason, "native_wake_unsupported");
  assert.equal(typeof codexMeta?.notified_at, "number");

  // Auto-return pass also skips Codex pending entries without touching AGY LS hub.
  const autoReturn = await runAutoReturnTick({
    stateDir,
    appDataDir,
    adapter: registry.resolve("agy"),
    registry,
    interjectedWakeGraceSec: 0,
    now: () => nowSec + 60,
    resolveTarget: (conversationId) => {
      resolvedHubConvs.push(conversationId);
      return fakeResolution;
    },
    deliver: async (conversationId) => {
      deliveredConvs.push(conversationId);
      return { ok: true, detail: "delivered" };
    },
  });
  assert.deepEqual(resolvedHubConvs, [agyConv]);
  assert.deepEqual(deliveredConvs, [agyConv]);
  assert.ok(
    autoReturn.skipped.some(
      (entry) => entry.conversation_id === codexConv && entry.reason === "native_wake_unsupported",
    ),
  );
});
