import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";

import { codexAdapter } from "./codex";
import { rmWithRetry } from "../../shared/utils";

const NO_PATH_ENV = { PATH: "", BRAWN_DISABLE_PATH_FALLBACKS: "1" };

test("codex buildCommand passes approval, cwd, and sandbox flags", () => {
  const [writeCmd, writeStdin] = codexAdapter.buildCommand({
    prompt: "fix bug",
    mode: "workspace_write",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    env: NO_PATH_ENV,
  });
  assert.equal(writeStdin, "fix bug");
  assert.deepEqual(writeCmd, [
    "codex",
    "-a",
    "never",
    "exec",
    "-C",
    "/tmp/repo",
    "-s",
    "workspace-write",
    "--json",
    "-o",
    "/tmp/last.txt",
    "-",
  ]);

  const [roCmd] = codexAdapter.buildCommand({
    prompt: "review",
    mode: "read_only",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    isGit: false,
    model: "deepseek/deepseek-v4.1-flash",
    env: NO_PATH_ENV,
  });
  assert.deepEqual(roCmd, [
    "codex",
    "-a",
    "never",
    "exec",
    "-C",
    "/tmp/repo",
    "-s",
    "read-only",
    "--json",
    "-o",
    "/tmp/last.txt",
    "--skip-git-repo-check",
    "-m",
    "deepseek/deepseek-v4.1-flash",
    "-",
  ]);
});

test("codex buildResumeCommand preserves sandbox and cwd flags for headless writes", () => {
  const [writeCmd, stdin] = codexAdapter.buildResumeCommand(
    {
      prompt: "apply targeted fix",
      mode: "workspace_write",
      effectiveCwd: "/tmp/repo",
      lastMsgPath: "/tmp/last.txt",
      env: NO_PATH_ENV,
    },
    "01a2703a-d659-7912-8046-e516e59b6a83",
  );
  assert.equal(stdin, "apply targeted fix");
  assert.deepEqual(writeCmd, [
    "codex",
    "-a",
    "never",
    "-s",
    "workspace-write",
    "-C",
    "/tmp/repo",
    "exec",
    "resume",
    "01a2703a-d659-7912-8046-e516e59b6a83",
    "--json",
    "-o",
    "/tmp/last.txt",
    "-",
  ]);

  const [roCmd] = codexAdapter.buildResumeCommand(
    {
      prompt: "follow-up check",
      mode: "read_only",
      effectiveCwd: "/tmp/repo",
      lastMsgPath: "/tmp/last.txt",
      isGit: false,
      model: "gpt-5-codex",
      env: NO_PATH_ENV,
    },
    "session-readonly",
  );
  assert.deepEqual(roCmd, [
    "codex",
    "-a",
    "never",
    "-s",
    "read-only",
    "-C",
    "/tmp/repo",
    "exec",
    "resume",
    "session-readonly",
    "--json",
    "-o",
    "/tmp/last.txt",
    "--skip-git-repo-check",
    "-m",
    "gpt-5-codex",
    "-",
  ]);
});

test("codex forwards explicit reasoningEffort on exec and resume without affecting inherit", () => {
  const [execCmd] = codexAdapter.buildCommand({
    prompt: "fix",
    mode: "workspace_write",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    reasoningEffort: "medium",
    env: NO_PATH_ENV,
  });
  assert.deepEqual(execCmd.slice(0, 6), [
    "codex",
    "-a",
    "never",
    "-c",
    'model_reasoning_effort="medium"',
    "exec",
  ]);

  const [resumeCmd] = codexAdapter.buildResumeCommand(
    {
      prompt: "polish",
      mode: "workspace_write",
      effectiveCwd: "/tmp/repo",
      lastMsgPath: "/tmp/last.txt",
      reasoningEffort: "high",
      env: NO_PATH_ENV,
    },
    "sess-1",
  );
  assert.deepEqual(resumeCmd.slice(0, 9), [
    "codex",
    "-a",
    "never",
    "-c",
    'model_reasoning_effort="high"',
    "-s",
    "workspace-write",
    "-C",
    "/tmp/repo",
  ]);

  const [inheritCmd] = codexAdapter.buildCommand({
    prompt: "default",
    mode: "workspace_write",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    reasoningEffort: "inherit",
    env: NO_PATH_ENV,
  });
  assert.equal(inheritCmd.includes("-c"), false);
});

test("codex extractResult uses preloadedRaw without reading disk and falls back to stdoutPath when undefined", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-codex-extract-"));
  try {
    const raw = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-preloaded-1" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "m1", type: "agent_message", text: "summary from preloaded raw" },
      }),
    ].join("\n");

    // 1. Preloaded raw succeeds even when stdoutPath does not exist on disk.
    const missingStdout = path.join(root, "does-not-exist-stdout.log");
    const preloadedLastMsg = path.join(root, "preloaded_last.md");
    const fromPreloaded = codexAdapter.extractResult(missingStdout, preloadedLastMsg, raw);
    assert.equal(fromPreloaded.sessionId, "thread-preloaded-1");
    assert.equal(fs.readFileSync(preloadedLastMsg, "utf8"), "summary from preloaded raw");

    // 2. Undefined preloadedRaw (e.g. > MAX_SCAN_BYTES) falls back to reading stdoutPath.
    const diskStdout = path.join(root, "stdout.log");
    const diskLastMsg = path.join(root, "disk_last.md");
    fs.writeFileSync(
      diskStdout,
      [
        JSON.stringify({ type: "thread.started", thread_id: "thread-disk-2" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "m2", type: "agent_message", text: "summary from disk" },
        }),
      ].join("\n"),
      "utf8",
    );
    const fromDisk = codexAdapter.extractResult(diskStdout, diskLastMsg, undefined);
    assert.equal(fromDisk.sessionId, "thread-disk-2");
    assert.equal(fs.readFileSync(diskLastMsg, "utf8"), "summary from disk");
  } finally {
    rmWithRetry(root);
  }
});
