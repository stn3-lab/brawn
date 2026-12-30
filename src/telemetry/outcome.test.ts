// Unit coverage for `src/telemetry/outcome.ts`: inferring a job outcome from a
// CLI log without trusting the executor's exit code.

import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  inferOutcomeDetailsFromLog,
  inferOutcomeFromLog,
  resolveTerminationFailureReason,
} from "./outcome";
import { reconcileOrphanedJob } from "../wake/reconcile";
import { getJobMeta, upsertJobMeta } from "../shared/state_db";
import { jsonl } from "../../tests/helpers/fakeCli";
import { rmWithRetry } from "../shared/utils";

function tmpDir(prefix = "brawn-util-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    rmWithRetry(dir);
  }
}

test("inferOutcomeFromLog applies dsh semantic failure rules", () => {
  const dir = tmpDir();
  try {
    const log = path.join(dir, "stdout.log");
    fs.writeFileSync(
      log,
      `${jsonl(
        { type: "session", sessionId: "orphan" },
        { type: "final", reason: { kind: "error" }, text: "orphan failed" },
      )}\n`,
      "utf8",
    );
    assert.deepEqual(inferOutcomeFromLog(dir, "dsh"), { status: "failed", exitCode: 1 });
    assert.equal(
      fs.readFileSync(path.join(dir, "last_message.md"), "utf8"),
      "orphan failed",
    );

    fs.writeFileSync(
      log,
      `${jsonl(
        { type: "tool_result", callId: "c", status: "completed", result: "[exit code: 1]" },
        { type: "final", reason: { kind: "completed" }, text: "orphan ok" },
      )}\n`,
      "utf8",
    );
    fs.rmSync(path.join(dir, "last_message.md"), { force: true });
    assert.deepEqual(inferOutcomeFromLog(dir, "dsh"), { status: "completed", exitCode: 0 });
  } finally {
    cleanup(dir);
  }
});

test("inferOutcomeFromLog classifies agy interruption results as interrupted", () => {
  const dir = tmpDir("brawn-agy-outcome-");
  try {
    const log = path.join(dir, "stdout.log");
    const cases: Array<{ result: Record<string, unknown>; expected: { status: string; exitCode: number } }> = [
      { result: { status: "INTERRUPTED" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "CANCELLED" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "CANCELED" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "interrupted by user" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "context canceled" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "error: context canceled" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "signal: terminated" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "signal: killed" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "signal: interrupt" }, expected: { status: "interrupted", exitCode: 1 } },
      { result: { status: "ERROR", error: "The request was context canceled after reconnect." }, expected: { status: "failed", exitCode: 1 } },
      { result: { status: "ERROR", error: "Quota exceeded" }, expected: { status: "failed", exitCode: 1 } },
      { result: { status: "SUCCESS", response: "all done" }, expected: { status: "completed", exitCode: 0 } },
    ];
    for (const tc of cases) {
      fs.writeFileSync(log, `${JSON.stringify({ event: "result", result: tc.result })}\n`, "utf8");
      assert.deepEqual(
        inferOutcomeFromLog(dir, "agy", { persistSummary: false }),
        tc.expected,
        JSON.stringify(tc.result),
      );
    }
  } finally {
    cleanup(dir);
  }
});

test("reconcileOrphanedJob marks agy interrupted result logs as interrupted instead of failed", () => {
  const stateDir = tmpDir("brawn-agy-reconcile-");
  try {
    const jobId = "agy-orphan-int-1";
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const nowSec = 1_700_000_500;
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      executor: "agy",
      status: "running",
      pid: 999999,
      created_at: nowSec - 120,
      origin_conversation_id: "11111111-2222-4333-8444-555555555555",
    });
    const log = path.join(jobDir, "stdout.log");
    fs.writeFileSync(
      log,
      `${JSON.stringify({ event: "result", result: { status: "ERROR", error: "signal: terminated" } })}\n`,
      "utf8",
    );
    fs.utimesSync(log, nowSec - 60, nowSec - 60);

    assert.equal(reconcileOrphanedJob(jobDir, nowSec, { verifyIdentity: () => "dead" }), true);
    const meta = getJobMeta(stateDir, jobId);
    assert.equal(meta?.status, "interrupted");
    assert.equal(meta?.exit_code, 1);
    assert.equal(meta?.timeout_reason, "worker_exited");
    assert.equal(meta?.failure_reason, "signal: terminated");
  } finally {
    cleanup(stateDir);
  }
});

test("reconcileOrphanedJob populates human-readable failure_reason without overwriting existing reasons", () => {
  const stateDir = tmpDir("brawn-orphan-reason-");
  try {
    const nowSec = 1_700_000_500;
    const pidReusedDir = path.join(stateDir, "jobs", "codex-reused-1");
    fs.mkdirSync(pidReusedDir, { recursive: true });
    upsertJobMeta(stateDir, "codex-reused-1", {
      job_id: "codex-reused-1",
      executor: "codex",
      status: "running",
      pid: 999999,
      created_at: nowSec - 120,
      origin_conversation_id: "11111111-2222-4333-8444-555555555555",
    });
    assert.equal(reconcileOrphanedJob(pidReusedDir, nowSec, { verifyIdentity: () => "mismatch" }), true);
    const reusedMeta = getJobMeta(stateDir, "codex-reused-1");
    assert.equal(reusedMeta?.status, "interrupted");
    assert.equal(reusedMeta?.timeout_reason, "worker_pid_reused");
    assert.equal(reusedMeta?.failure_reason, "Process PID was reused after unexpected exit");

    const preservedDir = path.join(stateDir, "jobs", "codex-preserved-1");
    fs.mkdirSync(preservedDir, { recursive: true });
    const longMultilineReason = [
      "AssertionError: expected detailed failure report to remain verbatim",
      "    at runCheck (/tmp/project/src/check.ts:42:11)",
      `context: ${"x".repeat(260)}`,
    ].join("\n");
    assert.ok(longMultilineReason.length > 240);
    upsertJobMeta(stateDir, "codex-preserved-1", {
      job_id: "codex-preserved-1",
      executor: "codex",
      status: "running",
      pid: 999999,
      failure_reason: longMultilineReason,
      created_at: nowSec - 120,
      origin_conversation_id: "11111111-2222-4333-8444-555555555555",
    });
    assert.equal(reconcileOrphanedJob(preservedDir, nowSec, { verifyIdentity: () => "dead" }), true);
    const preservedMeta = getJobMeta(stateDir, "codex-preserved-1");
    assert.equal(preservedMeta?.status, "interrupted");
    assert.equal(preservedMeta?.timeout_reason, "worker_exited");
    assert.equal(preservedMeta?.failure_reason, longMultilineReason);

    // Failed job with no inferred error detail must NOT get interruption copy from orphanReason.
    assert.equal(
      resolveTerminationFailureReason({
        status: "failed",
        inferredReason: null,
        timeoutReason: "worker_pid_reused",
        executor: "codex",
      }),
      "Worker exited with error",
    );
    const failedNoDetailDir = path.join(stateDir, "jobs", "codex-failed-nodetail");
    fs.mkdirSync(failedNoDetailDir, { recursive: true });
    upsertJobMeta(stateDir, "codex-failed-nodetail", {
      job_id: "codex-failed-nodetail",
      executor: "codex",
      status: "running",
      pid: 999999,
      created_at: nowSec - 120,
      origin_conversation_id: "11111111-2222-4333-8444-555555555555",
    });
    const failedLog = path.join(failedNoDetailDir, "stdout.log");
    fs.writeFileSync(failedLog, '{"type":"turn.failed"}\n', "utf8");
    fs.utimesSync(failedLog, nowSec - 60, nowSec - 60);
    assert.equal(reconcileOrphanedJob(failedNoDetailDir, nowSec, { verifyIdentity: () => "mismatch" }), true);
    const failedMeta = getJobMeta(stateDir, "codex-failed-nodetail");
    assert.equal(failedMeta?.status, "failed");
    assert.equal(failedMeta?.timeout_reason, null);
    assert.equal(failedMeta?.failure_reason, "Worker exited with error");

    // Secrets (API keys, Bearer tokens) in inferred result.error must be redacted.
    const secretDir = path.join(stateDir, "jobs", "agy-secret-err");
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(
      path.join(secretDir, "stdout.log"),
      `${JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          error: "HTTP 401 with Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload and key sk-proj-1234567890abcdef",
        },
      })}\n`,
      "utf8",
    );
    const detailed = inferOutcomeDetailsFromLog(secretDir, "agy", { persistSummary: false });
    assert.equal(detailed?.status, "failed");
    assert.ok(detailed?.failureReason);
    assert.doesNotMatch(detailed.failureReason, /eyJhbGciOiJIUzI1NiJ9|sk-proj-1234567890abcdef/);
    assert.match(detailed.failureReason, /Bearer <redacted>/);
    assert.match(detailed.failureReason, /<redacted>/);
  } finally {
    cleanup(stateDir);
  }
});
