import assert from "node:assert/strict";
import { test } from "vitest";

import { claudeAdapter } from "./claude";

const NO_PATH_ENV = { PATH: "", GEMINIRON_DISABLE_PATH_FALLBACKS: "1" };

test("claude buildCommand and buildResumeCommand preserve permissions and forward effort", () => {
  const [execCmd, execStdin] = claudeAdapter.buildCommand({
    prompt: "fix bug",
    mode: "workspace_write",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    reasoningEffort: "medium",
    env: NO_PATH_ENV,
  });
  assert.equal(execStdin, null);
  assert.ok(execCmd.includes("--effort"));
  assert.equal(execCmd[execCmd.indexOf("--effort") + 1], "medium");
  assert.ok(execCmd.includes("acceptEdits"));

  const [resumeCmd] = claudeAdapter.buildResumeCommand(
    {
      prompt: "follow up",
      mode: "workspace_write",
      effectiveCwd: "/tmp/repo",
      lastMsgPath: "/tmp/last.txt",
      model: "claude-sonnet-4-6",
      reasoningEffort: "high",
      env: NO_PATH_ENV,
    },
    "sess-claude-1",
  );
  assert.equal(resumeCmd[resumeCmd.indexOf("--resume") + 1], "sess-claude-1");
  assert.equal(resumeCmd[resumeCmd.indexOf("--model") + 1], "claude-sonnet-4-6");
  assert.equal(resumeCmd[resumeCmd.indexOf("--effort") + 1], "high");
  assert.equal(resumeCmd[resumeCmd.indexOf("--permission-mode") + 1], "acceptEdits");

  const [inheritCmd] = claudeAdapter.buildCommand({
    prompt: "review",
    mode: "read_only",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    reasoningEffort: "inherit",
    env: NO_PATH_ENV,
  });
  assert.equal(inheritCmd.includes("--effort"), false);
  assert.equal(inheritCmd[inheritCmd.indexOf("--permission-mode") + 1], "dontAsk");
});
