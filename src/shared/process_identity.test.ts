import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  captureProcessStartToken,
  parseLinuxProcStatStartTime,
  verifyProcessIdentity,
} from "./process_identity";
import { closeStateDb, getJobMeta, upsertJobMeta } from "./state_db";
import { reconcileOrphanedJob, superviseRunningJob } from "../wake/reconcile";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-pid-identity-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeStateDb(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("process_identity", () => {
  it("parses Linux /proc/<pid>/stat starttime even with spaces and parentheses in comm", () => {
    // Fields 1..22: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
    const stat = "12345 (node (worker 1)) S 1 12345 12345 0 -1 4194304 10 0 0 0 5 2 0 0 20 0 4 0 987654321 100 50";
    expect(parseLinuxProcStatStartTime(stat)).toBe("987654321");
    expect(parseLinuxProcStatStartTime("corrupt-without-paren")).toBeNull();
  });

  it("captures platform-specific start tokens cleanly via hooks", () => {
    const linuxStat = "99 (node) S 1 99 99 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 424242 0 0";
    expect(
      captureProcessStartToken(99, {
        platform: "linux",
        readProcStat: () => linuxStat,
      }),
    ).toBe("linux:424242");

    expect(
      captureProcessStartToken(99, {
        platform: "darwin",
        execToken: () => "Thu Dec 24 16:30:00 2026",
      }),
    ).toBe("posix:Thu Dec 24 16:30:00 2026");

    expect(
      captureProcessStartToken(99, {
        platform: "win32",
        execToken: () => "2026-12-24T08:30:00.0000000Z",
      }),
    ).toBe("win32:2026-12-24T08:30:00.0000000Z");
  });

  it("captures a live start token for the current process or degrades safely when ps is restricted", () => {
    const token = captureProcessStartToken(process.pid);
    if (token !== null) {
      expect(verifyProcessIdentity(process.pid, token)).toBe("match");
      expect(verifyProcessIdentity(process.pid, "posix:Thu Jan 1 00:00:00 1970")).toBe("mismatch");
    } else {
      // Restricted sandboxes (e.g. macOS Seatbelt) may block `ps`; verification
      // must fail safe to "unknown" rather than falsely claiming "dead"/"mismatch".
      expect(verifyProcessIdentity(process.pid, "posix:Thu Jan 1 00:00:00 1970")).toBe("unknown");
    }
  });

  it("distinguishes dead, match, mismatch, and unknown identities", () => {
    expect(verifyProcessIdentity(999, "posix:t1", { isAlive: () => false })).toBe("dead");
    expect(verifyProcessIdentity(999, null, { isAlive: () => true })).toBe("unknown");
    expect(
      verifyProcessIdentity(999, "posix:t1", {
        platform: "darwin",
        isAlive: () => true,
        execToken: () => "t1",
      }),
    ).toBe("match");
    expect(
      verifyProcessIdentity(999, "posix:t1", {
        platform: "darwin",
        isAlive: () => true,
        execToken: () => "t2",
      }),
    ).toBe("mismatch");
    expect(
      verifyProcessIdentity(999, "posix:t1", {
        platform: "darwin",
        isAlive: () => true,
        execToken: () => null,
      }),
    ).toBe("unknown");
  });

  it("reconciles reused-PID jobs as interrupted and never terminates an unrelated PID", () => {
    const stateDir = makeTempStateDir();
    const jobId = "codex-pid-reuse";
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const nowSec = 1_700_000_500;
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      status: "running",
      executor: "codex",
      pid: process.pid,
      pid_started_at: "posix:Thu Jan 1 00:00:00 1970",
      created_at: nowSec - 400,
      timeout_sec: 60,
    });

    let terminatedPid: number | null = null;
    const supResult = superviseRunningJob(jobDir, nowSec, {
      verifyIdentity: () => "mismatch",
      terminate: (pid) => {
        terminatedPid = pid;
        return true;
      },
    });
    expect(supResult).toBe("skipped");
    expect(terminatedPid).toBeNull();

    const reconciled = reconcileOrphanedJob(jobDir, nowSec, {
      verifyIdentity: () => "mismatch",
    });
    expect(reconciled).toBe(true);
    const updated = getJobMeta(stateDir, jobId);
    expect(updated?.status).toBe("interrupted");
    expect(updated?.timeout_reason).toBe("worker_pid_reused");
  });
});
