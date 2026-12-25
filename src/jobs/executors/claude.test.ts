import assert from "node:assert/strict";
import { test } from "vitest";

import { claudeAdapter } from "./claude";

const NO_PATH_ENV = { PATH: "", BRAWN_DISABLE_PATH_FALLBACKS: "1" };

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

test("claude read-only reviewers get git-only Bash and a bounded turn cap", () => {
  const [cmd] = claudeAdapter.buildCommand({
    prompt: "review",
    mode: "read_only",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    role: "reviewer",
    env: { ...NO_PATH_ENV, BRAWN_CLAUDE_REVIEWER_MAX_TURNS: "12" },
  });
  assert.equal(cmd[cmd.indexOf("--tools") + 1], "Read,Glob,Grep,Bash");
  assert.equal(
    cmd[cmd.indexOf("--allowedTools") + 1],
    "Read,Glob,Grep,Bash(git diff*),Bash(git status*),Bash(git log*),Bash(git show*)",
  );
  assert.equal(
    cmd[cmd.indexOf("--disallowedTools") + 1],
    "Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch",
  );
  assert.equal(cmd[cmd.indexOf("--max-turns") + 1], "12");

  const [defaultCmd] = claudeAdapter.buildCommand({
    prompt: "review",
    mode: "read_only",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    env: NO_PATH_ENV,
  });
  assert.equal(defaultCmd[defaultCmd.indexOf("--max-turns") + 1], "25");

  const [writerCmd] = claudeAdapter.buildCommand({
    prompt: "fix",
    mode: "workspace_write",
    effectiveCwd: "/tmp/repo",
    lastMsgPath: "/tmp/last.txt",
    role: "implementer",
    env: NO_PATH_ENV,
  });
  assert.equal(writerCmd.includes("--max-turns"), false);
});
