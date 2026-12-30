import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import { JobManager } from "../jobs/manager";
import { closeStateDb } from "../shared/state_db";
import { startNotifier } from "../wake/tick";
import { formatDiagnosticsBundle } from "./diagnostics_log";
import { rmWithRetry } from "../shared/utils";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeStateDb(dir);
    rmWithRetry(dir);
  }
});

describe("Wave 2 diagnostics bundle and event-driven wake trigger", () => {
  it("formats recent failed tasks and wake audits while scrubbing secrets and home paths", () => {
    const bundle = formatDiagnosticsBundle({
      doctor: null,
      buildInfo: null,
      abnormalExits: [],
      tailLines: ["2026-12-24T00:00:00Z [wake] ok"],
      homeDir: "/Users/alice",
      platform: "darwin",
      recentFailures: [
        {
          job_id: "codex-fail-1",
          executor: "codex",
          status: "failed",
          exit_code: 1,
          reason: "Authorization: Bearer sk-secret-token-123 at /Users/alice/repo",
          finished_at: "2026-12-24T08:00:00.000Z",
          stderr_tail: "fatal: csrf_token=supersecret999 in /Users/alice/app",
          stdout_tail: "step 1 ok",
        },
      ],
      recentWakeAudits: [
        {
          job_id: "codex-fail-1",
          status: "failed",
          verified: false,
          verification: "timeout",
          attempts: 3,
          resolution_reason: "ls_rpc",
          last_error: "rpc error token=leakme123",
          exhausted: true,
        },
      ],
    });

    expect(bundle).toContain("### Recent Failed / Interrupted Tasks");
    expect(bundle).toContain("codex-fail-1");
    expect(bundle).toContain("### Recent Wake Delivery Audits");
    expect(bundle).toContain("exhausted=true");
    expect(bundle).not.toContain("sk-secret-token-123");
    expect(bundle).not.toContain("supersecret999");
    expect(bundle).not.toContain("leakme123");
    expect(bundle).not.toContain("/Users/alice");
    expect(bundle).toContain("~/app");
  });

  it("scrubs authorization headers inside JSON abnormal-exit logs without breaking JSON", () => {
    const jsonLine =
      '2026-12-24T08:00:00.000Z [job_abnormal_exit] ' +
      '{"job_id":"codex-json","stderr_tail":"Authorization: Digest username=\\"u\\", response=\\"secretresp\\""}';
    const bundle = formatDiagnosticsBundle({
      doctor: null,
      buildInfo: null,
      abnormalExits: [],
      tailLines: [jsonLine],
      homeDir: "/Users/alice",
      platform: "darwin",
    });
    expect(bundle).not.toContain("secretresp");
    expect(bundle).not.toContain("username");
    const start = bundle.indexOf('{"job_id":"codex-json"');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = bundle.indexOf("\n", start);
    const parsed = JSON.parse(bundle.slice(start, end === -1 ? undefined : end));
    expect(parsed.job_id).toBe("codex-json");
    expect(parsed.stderr_tail).toBe("Authorization: Digest <redacted>");
  });

  it("redacts JSON-embedded Cookie / X-Brawn-Token headers while preserving valid JSON", () => {
    const bundle = formatDiagnosticsBundle({
      doctor: null,
      buildInfo: null,
      abnormalExits: [],
      tailLines: [
        '2026-12-24T08:00:00.000Z [job_abnormal_exit] {"error":"Cookie: session=abc123"}',
        '2026-12-24T08:00:01.000Z [job_abnormal_exit] {"error":"X-Brawn-Token: secret123"}',
      ],
      homeDir: "/Users/alice",
      platform: "darwin",
    });
    expect(bundle).not.toContain("abc123");
    expect(bundle).not.toContain("secret123");
    const cookieLine = bundle
      .split("\n")
      .find((line) => line.includes('{"error":"Cookie:'));
    const tokenLine = bundle
      .split("\n")
      .find((line) => line.includes('{"error":"X-Brawn-Token:'));
    expect(JSON.parse(cookieLine!.slice(cookieLine!.indexOf("{"))).error).toBe(
      "Cookie: <redacted>",
    );
    expect(JSON.parse(tokenLine!.slice(tokenLine!.indexOf("{"))).error).toBe(
      "X-Brawn-Token: <redacted>",
    );
  });

  it("triggers immediate notifier wake tick without waiting for the polling interval", async () => {
    const stateDir = makeTempDir("brawn-wake-trigger-");
    let wakeProbes = 0;
    const adapter = new GenericHostAdapter();
    const handle = startNotifier({
      adapter,
      stateDir,
      intervalMs: 60_000,
      now: () => {
        wakeProbes += 1;
        return Date.now() / 1000;
      },
    });
    try {
      // Wait for initial startup tick to settle.
      await new Promise((r) => setTimeout(r, 30));
      const before = wakeProbes;
      handle.trigger();
      await new Promise((r) => setTimeout(r, 40));
      expect(wakeProbes).toBeGreaterThan(before);
    } finally {
      handle.stop();
    }
  });

  it("invokes onJobFinalized immediately when a runner completes", async () => {
    const stateDir = makeTempDir("brawn-finalize-cb-state-");
    const repoDir = makeTempDir("brawn-finalize-cb-repo-");
    const finalized: string[] = [];
    const manager = new JobManager(stateDir, {
      hostAdapter: new GenericHostAdapter(),
      probeCapabilities: async () => ({
        codex: true,
        claude: false,
        dsh: false,
        agy: false,
        agentapi: false,
        default_executor: "codex",
        executors: [{ name: "codex", available: true, path: "/usr/bin/codex", version: "1.0", is_default: true }],
      }),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    manager.setOnJobFinalized((jobId) => finalized.push(jobId));
    try {
      const dispatched = await manager.dispatchTask({
        executor: "codex",
        prompt: "quick task",
        cwd: repoDir,
        mode: "read_only",
      });
      const jobId = String(dispatched.job_id);
      await manager.doneEvents.get(jobId)?.promise;
      expect(finalized).toEqual([jobId]);
    } finally {
      manager.dispose();
    }
  });
});
