import assert from "node:assert/strict";
import { test } from "vitest";

import { codexAdapter } from "./codex";

const NO_PATH_ENV = { PATH: "", GEMINIRON_DISABLE_PATH_FALLBACKS: "1" };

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
