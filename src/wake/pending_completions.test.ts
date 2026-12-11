import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as jobs from "../jobs/jobs";
import { JobManager } from "../jobs/jobs";
import * as pending from "./pending_completions";
import { addPendingCompletion, autoConfirmPendingForJob, listPendingCompletions, pruneStalePendingCompletions, readPendingCompletions, writePendingCompletions, type PendingCompletion } from "./pending_completions";
import { spawn, spawnSync } from "node:child_process";
import { classifyDshEvents } from "../jobs/dsh";
import * as git_ops from "../jobs/git_ops";
import * as notifier from "./notifier";
import * as server from "../../tests/helpers/cockpitHarness";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import * as wake from "./wake_anchor";
import { callTool, initRepo } from "../../tests/helpers/serverHarness";

type Dict = Record<string, any>;
const CONV = "cccccccc-3333-4333-8333-cccccccccccc";
const NOW = 1_700_000_000;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "geminiron-pending-"));
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function seedJob(stateDir: string, meta: Record<string, any>): void {
  const jobDir = path.join(stateDir, "jobs", String(meta.job_id));
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify({
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      origin_conversation_id: CONV,
      status: "completed",
      exit_code: 0,
      created_at: NOW - 60,
      finished_at: NOW - 30,
      changed_files: [],
      changed_files_count: 0,
      ...meta,
    }),
    "utf8",
  );
}

function item(overrides: Partial<PendingCompletion> = {}): PendingCompletion {
  return {
    id: "pending-old",
    job_id: "pending-old",
    conversation_id: CONV,
    batch_id: "batch-old",
    task_title: "Old deferred task",
    status: "completed",
    summary: "done",
    message: "done",
    created_at: NOW - 120,
    wake_deferred_at: NOW - 90,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
    ...overrides,
  };
}

test("newer batch prunes older-batch pending entries but never same-batch siblings", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, { job_id: "old-1", batch_id: "batch-old", created_at: NOW - 200 });
    seedJob(stateDir, { job_id: "new-1", batch_id: "batch-new", created_at: NOW - 20 });
    writePendingCompletions(stateDir, [
      item({ id: "stale", job_id: "stale", batch_id: "batch-old", wake_deferred_at: NOW - 90 }),
      item({ id: "same", job_id: "same", batch_id: "batch-new", wake_deferred_at: NOW - 90 }),
    ]);

    const pruned = pruneStalePendingCompletions(stateDir, CONV);
    assert.deepEqual(pruned.map((entry) => entry.id), ["stale"]);
    const left = readPendingCompletions(stateDir);
    assert.deepEqual(left.map((entry) => entry.id), ["same"], "same-batch sibling survives");
  } finally {
    cleanup(stateDir);
  }
});

test("a new batch that started before the deferral does not prune", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, { job_id: "old", batch_id: "batch-old", created_at: NOW - 300 });
    seedJob(stateDir, { job_id: "new", batch_id: "batch-new", created_at: NOW - 200 });
    writePendingCompletions(stateDir, [
      item({ id: "fresh", job_id: "fresh", batch_id: "batch-old", wake_deferred_at: NOW - 50 }),
    ]);
    assert.deepEqual(pruneStalePendingCompletions(stateDir, CONV), []);
    assert.equal(listPendingCompletions(stateDir, CONV).length, 1);
  } finally {
    cleanup(stateDir);
  }
});

test("a newer batch started after wake_deferred_at prunes an older-batch item", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, { job_id: "old", batch_id: "batch-old", created_at: NOW - 300 });
    // Strictly after the pending item's deferral tick.
    seedJob(stateDir, { job_id: "new", batch_id: "batch-new", created_at: NOW - 20 });
    writePendingCompletions(stateDir, [
      item({
        id: "stale",
        job_id: "stale",
        batch_id: "batch-old",
        created_at: NOW - 200,
        wake_deferred_at: NOW - 90,
      }),
    ]);
    assert.deepEqual(
      pruneStalePendingCompletions(stateDir, CONV).map((entry) => entry.id),
      ["stale"],
    );
  } finally {
    cleanup(stateDir);
  }
});

test("a sibling batch started before wake_deferred_at never prunes prematurely", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, { job_id: "old", batch_id: "batch-old", created_at: NOW - 300 });
    // Started after the job completed but BEFORE it was deferred: same wave.
    seedJob(stateDir, { job_id: "sibling", batch_id: "batch-sibling", created_at: NOW - 100 });
    writePendingCompletions(stateDir, [
      item({
        id: "still-actionable",
        job_id: "still-actionable",
        batch_id: "batch-old",
        created_at: NOW - 120,
        wake_deferred_at: NOW - 90,
      }),
    ]);
    assert.deepEqual(pruneStalePendingCompletions(stateDir, CONV), []);
    assert.equal(listPendingCompletions(stateDir, CONV).length, 1);
  } finally {
    cleanup(stateDir);
  }
});

test("non-positive wake_deferred_at falls back to created_at", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, { job_id: "old", batch_id: "batch-old", created_at: NOW - 300 });
    seedJob(stateDir, { job_id: "new", batch_id: "batch-new", created_at: NOW - 100 });
    writePendingCompletions(stateDir, [
      item({
        id: "fallback-stale",
        job_id: "fallback-stale",
        batch_id: "batch-old",
        created_at: NOW - 200,
        wake_deferred_at: 0,
      }),
      item({
        id: "fallback-fresh",
        job_id: "fallback-fresh",
        batch_id: "batch-old",
        created_at: NOW - 50,
        wake_deferred_at: 0,
      }),
    ]);
    assert.deepEqual(
      pruneStalePendingCompletions(stateDir, CONV).map((entry) => entry.id),
      ["fallback-stale"],
    );
  } finally {
    cleanup(stateDir);
  }
});

test("unbatched pending items survive a later unrelated batch (null and blank)", () => {
  const stateDir = tmp();
  try {
    seedJob(stateDir, { job_id: "unbatched-job", batch_id: null, created_at: NOW - 300 });
    seedJob(stateDir, { job_id: "later", batch_id: "batch-later", created_at: NOW - 10 });
    writePendingCompletions(stateDir, [
      item({
        id: "null-batch",
        job_id: "null-batch",
        batch_id: null,
        created_at: NOW - 200,
        wake_deferred_at: NOW - 100,
      }),
      item({
        id: "blank-batch",
        job_id: "blank-batch",
        batch_id: "   ",
        created_at: NOW - 200,
        wake_deferred_at: NOW - 100,
      }),
    ]);

    assert.deepEqual(pruneStalePendingCompletions(stateDir, CONV), []);
    assert.deepEqual(
      listPendingCompletions(stateDir, CONV).map((entry) => entry.id).sort(),
      ["blank-batch", "null-batch"],
      "unbatched completions are never silently dropped",
    );
  } finally {
    cleanup(stateDir);
  }
});

test("autoConfirmPendingForJob removes exactly the targeted entry", () => {
  const stateDir = tmp();
  try {
    writePendingCompletions(stateDir, [
      item({ id: "target", job_id: "target" }),
      item({ id: "other", job_id: "other" }),
    ]);
    const confirmed = autoConfirmPendingForJob(stateDir, "target");
    assert.deepEqual(confirmed.map((entry) => entry.id), ["target"]);
    assert.deepEqual(
      listPendingCompletions(stateDir, CONV).map((entry) => entry.id),
      ["other"],
    );
    assert.deepEqual(autoConfirmPendingForJob(stateDir, "missing"), []);
  } finally {
    cleanup(stateDir);
  }
});

function seedManagerJob(
  stateDir: string,
  jobId: string,
  meta: Record<string, any> = {},
): JobManager {
  const manager = new JobManager(stateDir, { env: {}, now: () => NOW });
  const jobDir = path.join(stateDir, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, "", "utf8");
  manager._save_meta({
    job_id: jobId,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW - 30,
    finished_at: NOW - 10,
    exit_code: 0,
    origin_conversation_id: CONV,
    batch_id: "batch-1",
    effective_cwd: stateDir,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  });
  return manager;
}

test("get_task_details auto-confirms a pending completion for that job", () => {
  const stateDir = tmp();
  try {
    const manager = seedManagerJob(stateDir, "job-details");
    addPendingCompletion(stateDir, item({ id: "job-details", job_id: "job-details" }));
    manager.get_task_details("job-details");
    assert.equal(listPendingCompletions(stateDir, CONV).length, 0);
  } finally {
    cleanup(stateDir);
  }
});

test("resume_task auto-confirms the pending entry even when resume then rejects", () => {
  const stateDir = tmp();
  try {
    // No session_id: resume rejects after the acknowledgement point.
    const manager = seedManagerJob(stateDir, "job-resume", { session_id: null });
    addPendingCompletion(stateDir, item({ id: "job-resume", job_id: "job-resume" }));
    assert.throws(
      () => manager.resumeTask({ jobId: "job-resume", prompt: "continue" }),
      /no recorded session_id/i,
    );
    assert.equal(listPendingCompletions(stateDir, CONV).length, 0);
  } finally {
    cleanup(stateDir);
  }
});

test("adding a pending completion notifies the sidebar-title lifecycle", async () => {
  const stateDir = tmp();
  try {
    const sidebar = await import("../cockpit/sidebar_title");
    addPendingCompletion(stateDir, item({ batch_id: "batch-1" }));
    // No running/attention jobs on disk, so the resolver's third state applies.
    assert.equal(
      sidebar.computeDesiredSidebarPrefix([], {
        stateDir,
        conversationId: CONV,
        now: NOW,
      }),
      "🔔 ",
    );
  } finally {
    cleanup(stateDir);
  }
});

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

test("M2/M6 report confirms only the delivered ids and merges into one wake", async () => {
  const stateDir = tmp();
  try {
    const conversation = "dddddddd-4444-4555-b666-777788889999";
    pending.addPendingCompletion(stateDir, pendingItem("job-a", conversation, 1000));
    pending.addPendingCompletion(stateDir, pendingItem("job-b", conversation, 1001));

    const sends: string[] = [];
    const outcome = await notifier.reportPendingCompletions({
    verifyDelivery: false,
      stateDir,
      conversationId: conversation,
      ids: ["job-a", "job-b"],
      resolveTarget: () => ({
        hub: {
          httpPort: 6555,
          csrfToken: "test",
          pid: process.pid,
          httpsPort: 6556,
          lsVersion: "2.39.0",
          hubFile: null,
          projectId: null,
          workspace: null,
        },
        hubs: [],
        target: null,
        reason: "single_live" as const,
        ownerPid: process.pid,
        lockedByLiveHub: false,
        liveHubCount: 1,
        detail: null,
      }),
      deliver: async (_conversation, message) => {
        sends.push(message);
        // Simulate a completion that lands while the wake-up is in flight.
        pending.addPendingCompletion(stateDir, pendingItem("job-concurrent", conversation, 1002));
        return { ok: true, detail: "" };
      },
    });
    assert.equal(outcome.ok, true);
    assert.equal(sends.length, 1, "N ids must cause exactly one wake-up");
    assert.match(sends[0], /job-a completed/);
    assert.match(sends[0], /job-b completed/);
    assert.deepEqual(
      new Set(outcome.reported.map((item) => item.id)),
      new Set(["job-a", "job-b"]),
    );

    const remaining = pending.listPendingCompletions(stateDir, conversation);
    assert.deepEqual(remaining.map((item) => item.id), ["job-concurrent"]);
  } finally {
    cleanup(stateDir);
  }
});

// ---------------------------------------------------------------------------
// M3 + M5: never clear the global inbox and surface real failures
// ---------------------------------------------------------------------------

test("M3/M5 confirm and server dismissal reject an unscoped wipe", async () => {
  const stateDir = tmp();
  try {
    const conversation = "eeeeeeee-5555-4666-b777-888899990000";
    pending.addPendingCompletion(stateDir, pendingItem("keep-me", conversation));

    assert.throws(
      () =>
        pending.confirmPendingCompletions(stateDir, {
          confirmedBy: "dismissed",
        }),
      /conversation or explicit id\/ids/,
    );
    assert.equal(pending.readPendingCompletions(stateDir).length, 1);

    // This case models a server with no host conversation binding. Passing an
    // empty env keeps an ambient ANTIGRAVITY_CONVERSATION_ID from the shell
    // that runs the tests out of the manager; otherwise an "unscoped" dismiss
    // silently adopts that host conversation and hides the guard under test.
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const srv = new server.CockpitHarness(manager);
    const response = await callTool(srv, "app_job_action", {
      action: "dismiss_pending",
    });
    assert.equal(response.result.isError, true);
    const body = textContent(response);
    assert.equal(body.ok, false);
    assert.match(String(body.detail), /conversation_id or pending_id/);
    assert.equal(pending.readPendingCompletions(stateDir).length, 1);

    // Explicit ids are allowed without a conversation.
    const withIds = await callTool(srv, "app_job_action", {
      action: "dismiss_pending",
      pending_ids: ["keep-me"],
    });
    assert.equal(withIds.result.isError, false);
    assert.equal(textContent(withIds).ok, true);
    assert.equal(pending.readPendingCompletions(stateDir).length, 0);
  } finally {
    cleanup(stateDir);
  }
});

// ---------------------------------------------------------------------------
// M4: cross-process O_EXCL lock with stale-lock takeover
// ---------------------------------------------------------------------------

test("M4 pending inbox lock serializes across processes and reclaims stale locks", async () => {
  const stateDir = tmp();
  try {
    const lockPath = pending.pendingCompletionsLockPath(stateDir);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          "const fs=require('fs');",
          `const lock=${JSON.stringify(lockPath)};`,
          "fs.writeFileSync(lock,'child',{flag:'wx'});",
          "setTimeout(()=>{try{fs.rmSync(lock,{force:true})}catch{}},250);",
        ].join(""),
      ],
      { stdio: "ignore" },
    );
    try {
      await waitForFile(lockPath);
      const started = Date.now();
      pending.addPendingCompletion(stateDir, pendingItem("job-locked", "conversation-lock"));
      const waited = Date.now() - started;
      assert.ok(
        waited >= 150,
        `writer should wait for the live foreign lock (waited ${waited}ms)`,
      );
      assert.equal(pending.readPendingCompletions(stateDir).length, 1);
    } finally {
      child.kill();
    }

    // A stale lock must be atomically reclaimed instead of blocking forever.
    fs.writeFileSync(lockPath, "stale", "utf8");
    const old = Date.now() / 1000 - 20 * 60;
    fs.utimesSync(lockPath, old, old);
    pending.addPendingCompletion(stateDir, pendingItem("job-stale", "conversation-lock"));
    assert.equal(pending.readPendingCompletions(stateDir).length, 2);
    assert.equal(fs.existsSync(lockPath), false, "lock must be released after the write");
  } finally {
    cleanup(stateDir);
  }
});

// ---------------------------------------------------------------------------
// M7: recoverable permission denials do not poison a clean completion
// ---------------------------------------------------------------------------

test("M5/M6 side panel pending actions use one pending_ids request and surface failures", () => {
  const adapter = fs.readFileSync(
    path.join(process.cwd(), "ui/src/cockpit/sidePanelAdapter.ts"),
    "utf8",
  );
  assert.match(adapter, /args\.pending_ids/);
  assert.match(adapter, /payload\.ok === false/);
  assert.doesNotMatch(adapter, /for \(const id of targets\)/);
  assert.doesNotMatch(adapter, /args\.pending_id = id/);

  const topo = fs.readFileSync(
    path.join(process.cwd(), "ui/src/cockpit/miniTopo.ts"),
    "utf8",
  );
  assert.match(topo, /data-pending-act="report"/);
  assert.match(topo, /data-pending-all="1"/);
  assert.match(topo, /pending\.failedReport/);
  assert.match(topo, /pending\.failedDismiss/);
});
})();
