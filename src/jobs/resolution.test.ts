import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { JobManager } from "./jobs";
import {
  isTaskResolved,
  isTerminalFailureStatus,
  markTaskResolved,
  normalizeTaskResolution,
} from "./resolution";
import { conversationTitleStates } from "../daemon/sidebar_titles";

type Dict = Record<string, any>;

function tmp(prefix = "brawn-resolution-"): string {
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

function managerFor(stateDir: string): JobManager {
  return new JobManager(stateDir, {
    buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
  });
}

function writeMeta(
  manager: JobManager,
  meta: Record<string, any>,
): Record<string, any> {
  const jobId = String(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, "", "utf8");
  const full = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "failed",
    exit_code: 1,
    created_at: Math.floor(Date.now() / 1000) - 60,
    finished_at: Math.floor(Date.now() / 1000) - 30,
    session_id: "session-parent",
    stdout_path: stdoutPath,
    stderr_path: path.join(jobDir, "stderr.log"),
    last_msg_path: lastMsgPath,
    effective_cwd: manager.stateDir,
    ...meta,
  };
  manager.saveMeta(full);
  return full;
}

test("isTaskResolved understands the canonical shape and historical child jobs", () => {
  const failed = { job_id: "old", status: "failed" };
  const child = { job_id: "new", status: "running", parent_job_id: "old" };
  assert.equal(isTaskResolved(failed, [failed]), false);
  assert.equal(isTaskResolved(failed, [failed, child]), true, "historical resume");
  assert.equal(
    isTaskResolved(
      { job_id: "resolved", status: "failed", resolution: { kind: "dismissed", at: "2024-01-01T00:00:00.000Z" } },
      [],
    ),
    true,
  );
  assert.equal(
    isTaskResolved({ job_id: "old-brain", status: "failed", resolved_by_brain: true }, []),
    true,
  );
  assert.equal(normalizeTaskResolution({ kind: "nope", at: "x" }), null);
});

test("resume_task auto-resolves a failed parent and clears its red badge", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const manager = managerFor(stateDir);
    const parent = writeMeta(manager, {
      job_id: "parent-failed",
      status: "failed",
      origin_conversation_id: "conv-resume",
      effective_cwd: root,
    });
    const resumed = await manager.resumeTask({ jobId: parent.job_id, prompt: "try again" });
    const latestParent = manager.loadMeta(parent.job_id);
    assert.equal(latestParent.status, "failed", "status history is preserved");
    assert.equal(latestParent.resolution.kind, "resumed");
    assert.equal(latestParent.resolution.by_task_id, resumed.job_id);
    assert.ok(Date.parse(latestParent.resolution.at) > 0);
    assert.equal(resumed.parent_resolution.task_id, parent.job_id);

    const metas = manager.loadAllMetas();
    const states = conversationTitleStates(metas);
    assert.equal(states.get("conv-resume")?.failed ?? 0, 0, "red light must clear");
    await manager.waitOrPoll([resumed.job_id], 10);
  } finally {
    cleanup(stateDir, root);
  }
});

test("dispatch_task supersedes only scoped terminal failures and links by_task_id", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const manager = managerFor(stateDir);
    const failed = writeMeta(manager, {
      job_id: "old-failed",
      status: "failed",
      origin_conversation_id: "conv-super",
      project_root: root,
    });
    const running = writeMeta(manager, {
      job_id: "old-running",
      status: "running",
      origin_conversation_id: "conv-super",
      project_root: root,
    });
    const otherConversation = writeMeta(manager, {
      job_id: "other-failed",
      status: "failed",
      origin_conversation_id: "conv-other",
      project_root: root,
    });

    const dispatched = await manager.dispatchTask({
      executor: "codex",
      prompt: "replacement",
      cwd: root,
      originConversationId: "conv-super",
      supersedes: [
        failed.job_id,
        running.job_id,
        otherConversation.job_id,
        "missing-task",
      ],
    });

    const updated = manager.loadMeta(failed.job_id);
    assert.equal(updated.resolution.kind, "superseded");
    assert.equal(updated.resolution.by_task_id, dispatched.job_id);
    assert.equal(manager.loadMeta(running.job_id).resolution, undefined);
    assert.equal(manager.loadMeta(otherConversation.job_id).resolution, undefined);

    const report = dispatched.superseded as Record<string, any>;
    assert.deepEqual(report.resolved.map((entry: Dict) => entry.task_id), [failed.job_id]);
    assert.deepEqual(
      report.ignored.map((entry: Dict) => entry.task_id).sort(),
      [otherConversation.job_id, running.job_id, "missing-task"].sort(),
    );
    const states = conversationTitleStates(manager.loadAllMetas());
    assert.equal(states.get("conv-super")?.failed ?? 0, 0);
    await manager.waitOrPoll([dispatched.job_id], 10);
  } finally {
    cleanup(stateDir, root);
  }
});

test("cancel_task dismisses an already-failed task with a reason", async () => {
  const stateDir = tmp();
  try {
    const manager = managerFor(stateDir);
    const failed = writeMeta(manager, {
      job_id: "dismiss-me",
      status: "timed_out",
      origin_conversation_id: "conv-dismiss",
    });
    const result = await manager.manageJob("cancel", failed.job_id, 20, {
      reason: "superseded by a manual fix",
    });
    assert.equal(result.resolved, true);
    assert.equal(result.resolution.kind, "dismissed");
    assert.equal(result.resolution.reason, "superseded by a manual fix");
    const meta = manager.loadMeta(failed.job_id);
    assert.equal(meta.status, "timed_out");
    assert.equal(isTaskResolved(meta, manager.loadAllMetas()), true);
    assert.equal(conversationTitleStates(manager.loadAllMetas()).get("conv-dismiss")?.failed ?? 0, 0);
  } finally {
    cleanup(stateDir);
  }
});

test("legacy failed parent with an existing child is treated as resolved without new metadata", () => {
  const parent = { job_id: "legacy-parent", status: "failed" };
  const child = { job_id: "legacy-child", status: "completed", parent_job_id: "legacy-parent" };
  assert.equal(isTaskResolved(parent, [parent, child]), true);
  const marked = { job_id: "marked" };
  markTaskResolved(marked, { kind: "superseded", nowSec: 1_700_000_000, byTaskId: "new" });
  assert.equal((marked as Dict).resolution.kind, "superseded");
});

test("resume preserves an authoritative parent origin instead of a body redirect", async () => {
  const stateDir = tmp();
  const root = tmp();
  try {
    const manager = managerFor(stateDir);
    const parent = writeMeta(manager, {
      job_id: "origin-parent",
      status: "failed",
      origin_conversation_id: "conv-authoritative",
      effective_cwd: root,
    });
    const resumed = await manager.resumeTask({
      jobId: parent.job_id,
      prompt: "continue",
      originConversationId: "conv-hijack",
    });
    assert.equal(manager.loadMeta(resumed.job_id).origin_conversation_id, "conv-authoritative");
    await manager.waitOrPoll([resumed.job_id], 10);
  } finally {
    cleanup(stateDir, root);
  }
});

test("explicit resolve is idempotent and preserves resumed/superseded provenance", async () => {
  const stateDir = tmp();
  try {
    const manager = managerFor(stateDir);
    const failed = writeMeta(manager, {
      job_id: "already-resumed",
      status: "failed",
    });
    markTaskResolved(failed, {
      kind: "resumed",
      nowSec: 1_700_000_000,
      byTaskId: "child-task",
    });
    manager.saveMeta(failed);
    const result = await manager.manageJob("resolve", failed.job_id, 20, { reason: "late" });
    assert.equal(result.already_resolved, true);
    assert.equal(result.resolution.kind, "resumed");
    assert.equal(result.resolution.by_task_id, "child-task");
    const meta = manager.loadMeta(failed.job_id);
    assert.equal(meta.resolution.kind, "resumed");
    assert.equal(meta.resolution.by_task_id, "child-task");
    assert.equal(meta.resolution.reason, null);
  } finally {
    cleanup(stateDir);
  }
});

test("manager clamps oversized dismiss reasons and treats abnormal statuses as failures", async () => {
  const stateDir = tmp();
  try {
    const manager = managerFor(stateDir);
    const failed = writeMeta(manager, {
      job_id: "clamped-reason",
      status: "loop_guard",
      origin_conversation_id: "conv-abnormal",
    });
    const result = await manager.manageJob("cancel", failed.job_id, 20, {
      reason: "x".repeat(600),
    });
    assert.equal(result.resolution.kind, "dismissed");
    assert.equal(result.resolution.reason.length, 500);
    assert.equal(isTerminalFailureStatus("idle_timeout"), true);
    assert.equal(conversationTitleStates(manager.loadAllMetas()).get("conv-abnormal")?.failed ?? 0, 0);
  } finally {
    cleanup(stateDir);
  }
});

test("cancel_task on a running task immediately records dismissed resolution and stays idempotent", async () => {
  const stateDir = tmp();
  try {
    const manager = managerFor(stateDir);
    const running = writeMeta(manager, {
      job_id: "cancel-active",
      status: "running",
      exit_code: null,
      finished_at: null,
      origin_conversation_id: "conv-cancel-active",
    });
    const first = await manager.manageJob("cancel", running.job_id, 20, {
      reason: "no longer needed",
    });
    assert.equal(first.status, "canceled");
    assert.equal(first.resolved, true);
    assert.equal(first.resolution.kind, "dismissed");
    assert.equal(first.resolution.reason, "no longer needed");
    assert.ok(Date.parse(first.resolution.at) > 0);

    const meta = manager.loadMeta(running.job_id);
    assert.equal(meta.status, "canceled");
    assert.equal(meta.cancel_reason, "no longer needed");
    assert.equal(meta.resolution.kind, "dismissed");
    assert.equal(meta.resolution.reason, "no longer needed");
    assert.equal(isTaskResolved(meta, manager.loadAllMetas()), true);
    assert.equal(
      conversationTitleStates(manager.loadAllMetas()).get("conv-cancel-active")?.failed ?? 0,
      0,
    );

    const second = await manager.manageJob("cancel", running.job_id, 20, {
      reason: "late duplicate cancel",
    });
    assert.equal(second.status, "canceled");
    assert.equal(second.resolved, true);
    assert.deepEqual(second.resolution, first.resolution);
    assert.equal(manager.loadMeta(running.job_id).cancel_reason, "no longer needed");
  } finally {
    cleanup(stateDir);
  }
});

test("sidebar derivation counts unresolved abnormal statuses as red failures", () => {
  const states = conversationTitleStates([
    { job_id: "loop", status: "loop_guard", origin_conversation_id: "conv-loop" },
    { job_id: "idle", status: "idle_timeout", origin_conversation_id: "conv-idle" },
    { job_id: "canceled", status: "canceled", origin_conversation_id: "conv-canceled" },
  ]);
  assert.equal(states.get("conv-loop")?.failed, 1);
  assert.equal(states.get("conv-idle")?.failed, 1);
  assert.equal(states.get("conv-canceled")?.failed ?? 0, 0);
});
