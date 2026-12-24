import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import { DISPATCH_REQUEST_TIMEOUT_MS, DaemonClient } from "../mcp/daemon_client";
import { TOOL_DEFINITIONS } from "../mcp/tools";
import { closeStateDb } from "../shared/state_db";
import { DispatchAbortedError } from "./dispatch";
import { JobManager } from "./manager";
import { VALID_REASONING_EFFORTS } from "./types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeCapabilities() {
  return {
    codex: true,
    claude: false,
    dsh: false,
    agy: false,
    agentapi: false,
    default_executor: "codex" as const,
    executors: [{ name: "codex" as const, available: true, path: "/usr/bin/codex", version: "1.0", is_default: true }],
  };
}

function initGitRepo(repoDir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "allowed.txt"), "initial\n");
  fs.writeFileSync(path.join(repoDir, "outside.txt"), "initial\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeStateDb(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1B dispatch, schema SSOT, wake honesty, and merge guard", () => {
  it("aligns MCP dispatch_task reasoning_effort and merge_task allow_outside_paths with backend contract", () => {
    const dispatchTool = TOOL_DEFINITIONS.find((t) => t.name === "dispatch_task");
    const props = (dispatchTool?.inputSchema as Record<string, any>)?.properties ?? {};
    expect(props.reasoning_effort?.enum).toEqual([...VALID_REASONING_EFFORTS]);
    expect(props.reasoning_effort?.enum).toContain("max");

    const mergeTool = TOOL_DEFINITIONS.find((t) => t.name === "merge_task");
    const mergeProps = (mergeTool?.inputSchema as Record<string, any>)?.properties ?? {};
    expect(mergeProps.allow_outside_paths?.type).toBe("boolean");
  });

  it("reports end_your_turn:false and auto_wake_supported:false when host lacks native wake", async () => {
    const stateDir = makeTempDir("brawn-wake-honesty-state-");
    const repoDir = makeTempDir("brawn-wake-honesty-repo-");
    const manager = new JobManager(stateDir, {
      hostAdapter: new GenericHostAdapter(),
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    try {
      const result = await manager.dispatchTask({
        executor: "codex",
        prompt: "inspect",
        cwd: repoDir,
        mode: "read_only",
        role: "explorer",
      });
      expect(result.end_your_turn).toBe(false);
      expect(result.auto_wake_supported).toBe(false);
      expect(String(result.next_step)).toMatch(/inspect_task|list_tasks/);
      await manager.doneEvents.get(String(result.job_id))?.promise;
    } finally {
      manager.dispose();
    }
  });

  it("aborts pre-spawn dispatch without spawning a ghost worker or persisting a job", async () => {
    const stateDir = makeTempDir("brawn-abort-state-");
    const repoDir = makeTempDir("brawn-abort-repo-");
    let spawnCalled = false;
    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => {
        spawnCalled = true;
        return [[process.execPath, "-e", "process.exit(0)"], null];
      },
    });
    try {
      const controller = new AbortController();
      controller.abort(new Error("client disconnected"));
      await expect(
        manager.dispatchTask({
          executor: "codex",
          prompt: "should not run",
          cwd: repoDir,
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(DispatchAbortedError);
      expect(spawnCalled).toBe(false);
      expect(manager.loadAllMetas()).toHaveLength(0);
    } finally {
      manager.dispose();
    }
  });

  it("blocks worktree merge when edits fall outside allowed_paths unless allowOutsidePaths is true", async () => {
    const stateDir = makeTempDir("brawn-merge-guard-state-");
    const repoDir = makeTempDir("brawn-merge-guard-repo-");
    initGitRepo(repoDir);

    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: (_executor, _prompt, effectiveCwd) => [
        [
          process.execPath,
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path.join(effectiveCwd, "outside.txt"))}, "modified\\n");`,
        ],
        null,
      ],
    });
    try {
      const result = await manager.dispatchTask({
        executor: "codex",
        prompt: "edit files",
        cwd: repoDir,
        useWorktree: true,
        allowedPaths: ["allowed.txt"],
      });
      const jobId = String(result.job_id);
      await manager.doneEvents.get(jobId)?.promise;

      const blocked = await manager.mergeWorktree(jobId, { cleanup: true });
      expect(blocked.applied).toBe(false);
      expect(blocked.blocked_by_allowed_paths).toBe(true);
      expect(blocked.outside_allowed_paths).toEqual(["outside.txt"]);
      expect(fs.readFileSync(path.join(repoDir, "outside.txt"), "utf8")).toBe("initial\n");

      const forced = await manager.mergeWorktree(jobId, {
        cleanup: true,
        allowOutsidePaths: true,
      });
      expect(forced.applied).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, "outside.txt"), "utf8")).toBe("modified\n");
    } finally {
      manager.dispose();
    }
  });

  it("honors per-request timeout overrides on DaemonClient.post", async () => {
    expect(DISPATCH_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    const client = new DaemonClient({
      requestTimeoutMs: 50,
      ensureDaemon: async () => ({
        pid: process.pid,
        port: 12345,
        token: "tok",
        mode: "standalone",
        version: "0.2.5-beta",
        started_at: new Date().toISOString(),
        host_adapter: "agy",
      }),
      fetchImpl: async (_url, init) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 120);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true }),
          json: async () => ({ ok: true }),
        };
      },
    });
    // Default 50ms timeout aborts a 120ms request.
    await expect(client.post("/api/fast", {})).rejects.toThrow(/timed out/i);
    // Explicit 500ms override succeeds cleanly.
    const res = await client.post("/api/tasks", {}, undefined, 500);
    expect(res.ok).toBe(true);
  });
});
