import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  captureProcessStartToken,
  clearProcessIdentityCache,
  parseLinuxProcStatStartTime,
  verifyProcessIdentity,
} from "./process_identity";
import { closeStateDb, getJobMeta, upsertJobMeta } from "./state_db";
import { reconcileOrphanedJob, superviseRunningJob } from "../wake/reconcile";
import { JobManager } from "../jobs/manager";
import { rmWithRetry, signalProcessGraceful, terminateProcessGroupSync } from "./utils";

interface SpawnRecord {
  command: string;
  args: string[];
  options: Record<string, any>;
}

const spawnRecords: SpawnRecord[] = [];
let spawnOverride:
  | ((command: string, args: string[], options: Record<string, any>) => unknown)
  | null = null;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (command: string, args: string[], options: Record<string, any>) => {
      spawnRecords.push({ command, args, options });
      if (spawnOverride) return spawnOverride(command, args, options);
      return actual.spawnSync(command, args, options);
    },
  };
});

const ORIGINAL_PLATFORM = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-pid-identity-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: ORIGINAL_PLATFORM, configurable: true });
  spawnOverride = null;
  spawnRecords.length = 0;
  clearProcessIdentityCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeStateDb(dir);
    rmWithRetry(dir);
  }
});

describe("process_identity", () => {
  it("pins LC_ALL/TZ for ps, caches tokens per platform TTL, and honors bypassCache/custom hooks", () => {
    clearProcessIdentityCache();
    setPlatform("darwin");
    spawnOverride = () => ({
      error: undefined,
      status: 0,
      stdout: "Thu Dec 24 16:30:00 2026\n",
      stderr: "",
    });
    const first = captureProcessStartToken(424242);
    expect(first).toBe("posix:Thu Dec 24 16:30:00 2026");
    expect(spawnRecords).toHaveLength(1);
    expect(spawnRecords[0]?.command).toBe("ps");
    expect(spawnRecords[0]?.options.env).toMatchObject({ LC_ALL: "C", TZ: "UTC" });

    // Cached within the darwin 1.5s TTL.
    expect(captureProcessStartToken(424242)).toBe(first);
    expect(spawnRecords).toHaveLength(1);

    // Custom hooks never read or populate the default cache.
    expect(
      captureProcessStartToken(424242, {
        platform: "darwin",
        execToken: () => "hooked",
      }),
    ).toBe("posix:hooked");
    expect(spawnRecords).toHaveLength(1);

    // bypassCache forces a fresh probe even inside the TTL window.
    spawnOverride = () => ({
      error: undefined,
      status: 0,
      stdout: "Fri Dec 25 00:00:00 2026\n",
      stderr: "",
    });
    expect(captureProcessStartToken(424242, { bypassCache: true })).toBe(
      "posix:Fri Dec 25 00:00:00 2026",
    );
    expect(spawnRecords).toHaveLength(2);

    // win32 uses a 10s TTL and powershell.
    clearProcessIdentityCache();
    spawnRecords.length = 0;
    setPlatform("win32");
    spawnOverride = () => ({
      error: undefined,
      status: 0,
      stdout: "2026-12-24T08:30:00.0000000Z\n",
      stderr: "",
    });
    expect(captureProcessStartToken(555)).toBe("win32:2026-12-24T08:30:00.0000000Z");
    expect(captureProcessStartToken(555)).toBe("win32:2026-12-24T08:30:00.0000000Z");
    expect(spawnRecords).toHaveLength(1);
    expect(spawnRecords[0]?.command).toBe("powershell.exe");

    // linux has a 0ms TTL: every call probes fresh.
    clearProcessIdentityCache();
    spawnRecords.length = 0;
    setPlatform("linux");
    spawnOverride = () => ({ error: undefined, status: 0, stdout: "linux-ps\n", stderr: "" });
    captureProcessStartToken(999999);
    captureProcessStartToken(999999);
    expect(spawnRecords).toHaveLength(2);
  });

  it("bypasses stale cached identity before terminating in supervise and cancel paths", async () => {
    clearProcessIdentityCache();
    setPlatform("darwin");
    spawnOverride = () => ({ error: undefined, status: 0, stdout: "stale-token\n", stderr: "" });
    const expected = "posix:stale-token";
    expect(captureProcessStartToken(process.pid)).toBe(expected);
    spawnOverride = () => ({ error: undefined, status: 0, stdout: "new-token\n", stderr: "" });

    const stateDir = makeTempStateDir();
    const jobId = "codex-stale-cache";
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const nowSec = 1_700_000_500;
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      status: "running",
      executor: "codex",
      pid: process.pid,
      pid_started_at: expected,
      created_at: nowSec - 400,
      timeout_sec: 60,
    });
    let terminated = false;
    const supResult = superviseRunningJob(jobDir, nowSec, {
      terminate: () => {
        terminated = true;
        return true;
      },
    });
    expect(supResult).toBe("skipped");
    expect(terminated).toBe(false);

    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    try {
      await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
      clearProcessIdentityCache();
      spawnOverride = () => ({ error: undefined, status: 0, stdout: "child-old\n", stderr: "" });
      const childToken = "posix:child-old";
      expect(captureProcessStartToken(child.pid!)).toBe(childToken);
      spawnOverride = () => ({ error: undefined, status: 0, stdout: "child-new\n", stderr: "" });

      const cancelJobId = "codex-cancel-stale-cache";
      upsertJobMeta(stateDir, cancelJobId, {
        job_id: cancelJobId,
        status: "running",
        executor: "codex",
        pid: child.pid,
        pid_started_at: childToken,
        created_at: nowSec - 100,
        finished_at: null,
      });
      const manager = new JobManager(stateDir);
      try {
        const canceled = await manager.manageJob("cancel", cancelJobId);
        expect(canceled.status).toBe("canceled");
        await new Promise((resolve) => setTimeout(resolve, 60));
        let alive = true;
        try {
          process.kill(child.pid!, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(true);
      } finally {
        manager.dispose();
      }
    } finally {
      try {
        if (child.pid) process.kill(child.pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  it("memoizes routine tick probes but forces a cache-bypassing pre-kill recheck", () => {
    clearProcessIdentityCache();
    setPlatform("darwin");
    spawnOverride = () => ({ error: undefined, status: 0, stdout: "stale-token\n", stderr: "" });
    expect(captureProcessStartToken(process.pid)).toBe("posix:stale-token");
    // A new process reused this PID; the TTL cache still holds the old token.
    spawnOverride = () => ({ error: undefined, status: 0, stdout: "new-token\n", stderr: "" });

    const stateDir = makeTempStateDir();
    const jobId = "codex-tick-cache-bypass";
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const nowSec = 1_700_000_500;
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      status: "running",
      executor: "codex",
      pid: process.pid,
      pid_started_at: "posix:stale-token",
      created_at: nowSec - 400,
      timeout_sec: 100_000,
    });

    const routineCalls: Array<{ bypass: boolean | undefined }> = [];
    const killCalls: Array<{ bypass: boolean | undefined }> = [];
    const calls = (target: typeof routineCalls) => (_pid: number, _token: string | null | undefined, opts?: { bypassCache?: boolean }) => {
      target.push({ bypass: opts?.bypassCache });
      return "match" as const;
    };
    // Routine supervision checks stay on the cached path (no explicit bypass).
    expect(
      superviseRunningJob(jobDir, nowSec, {
        verifyIdentity: calls(routineCalls),
        terminate: () => true,
      }),
    ).toBe("ok");
    expect(routineCalls).toEqual([{ bypass: undefined }]);

    // The pre-kill recheck always asks the verifier to bypass both cache layers.
    const timedOutMeta = getJobMeta(stateDir, jobId)!;
    upsertJobMeta(stateDir, jobId, { ...timedOutMeta, timeout_sec: 60 });
    let terminated = 0;
    expect(
      superviseRunningJob(jobDir, nowSec + 100, {
        verifyIdentity: calls(killCalls),
        terminate: () => {
          terminated += 1;
          return true;
        },
      }),
    ).toBe("timed_out");
    expect(terminated).toBe(1);
    expect(killCalls).toEqual([{ bypass: undefined }, { bypass: true }]);
  });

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

  it("re-verifies process identity with bypassCache before both phase-1 SIGTERM and phase-2 escalation", () => {
    const stateDir = makeTempStateDir();
    const jobId = "agy-two-phase-identity";
    const jobDir = path.join(stateDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const nowSec = 1_700_000_500;
    upsertJobMeta(stateDir, jobId, {
      job_id: jobId,
      status: "running",
      executor: "agy",
      pid: 424242,
      pid_started_at: "posix:t-orig",
      created_at: nowSec - 400,
      timeout_sec: 60,
    });

    const phase1Calls: Array<boolean | undefined> = [];
    let gracefulCalls = 0;
    let hardCalls = 0;
    expect(
      superviseRunningJob(jobDir, nowSec, {
        graceSec: 10,
        verifyIdentity: (_pid, _token, opts) => {
          phase1Calls.push(opts?.bypassCache);
          return "match";
        },
        signalGraceful: () => {
          gracefulCalls += 1;
          return true;
        },
        terminate: () => {
          hardCalls += 1;
          return true;
        },
      }),
    ).toBe("terminating");
    expect(gracefulCalls).toBe(1);
    expect(hardCalls).toBe(0);
    expect(phase1Calls).toContain(true);

    // On phase 2 after grace, a bypassing recheck sees PID reuse (mismatch):
    // must finalize timed_out WITHOUT invoking hard terminate on the reused PID.
    const phase2Calls: Array<boolean | undefined> = [];
    expect(
      superviseRunningJob(jobDir, nowSec + 10, {
        graceSec: 10,
        verifyIdentity: (_pid, _token, opts) => {
          phase2Calls.push(opts?.bypassCache);
          return opts?.bypassCache ? "mismatch" : "match";
        },
        terminate: () => {
          hardCalls += 1;
          return true;
        },
      }),
    ).toBe("timed_out");
    expect(phase2Calls).toEqual([undefined, true]);
    expect(hardCalls).toBe(0);
    expect(getJobMeta(stateDir, jobId)?.status).toBe("timed_out");
  });

  it("uses non-forced taskkill /T on win32 for signalProcessGraceful and reserves /F for terminateProcessGroupSync", () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const fakeSpawnSync = (command: string, args: readonly string[]) => {
      calls.push({ command, args });
      return { error: undefined, status: 0 };
    };

    expect(
      signalProcessGraceful(777, "SIGTERM", {
        platform: "win32",
        spawnSync: fakeSpawnSync,
      }),
    ).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("taskkill");
    expect(calls[0]?.args).toEqual(["/PID", "777", "/T"]);

    expect(
      terminateProcessGroupSync(777, {
        platform: "win32",
        isAlive: () => false,
        spawnSync: fakeSpawnSync,
      }),
    ).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.command).toBe("taskkill");
    expect(calls[1]?.args).toEqual(["/PID", "777", "/T", "/F"]);
  });
});
