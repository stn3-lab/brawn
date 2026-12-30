import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { JobManager } from "./manager";
import type { CliBuildExtras } from "./types";
import {
  EXECUTION_HINTS_ENV,
  composeExecutionPrompt,
  executionEfficiencyPreamble,
  executionHintsEnabled,
} from "./execution_hints";
import { conciseTitleFromPrompt } from "./text";
import { rmWithRetry } from "../shared/utils";

const ROLE = "[Role: Focused Implementer]";

test("implementer and tester hints push batched calls and one final full gate", () => {
  for (const role of ["implementer", "tester"]) {
    const prompt = composeExecutionPrompt(role, "Fix the bug.", ROLE, { env: {} });
    assert.ok(prompt.startsWith(ROLE));
    assert.match(prompt, /\[Execution Efficiency\]/);
    assert.match(prompt, /3-6 independent/);
    assert.match(prompt, /redundant reasoning and re-reads/);
    assert.match(prompt, /targeted tests/);
    assert.match(prompt, /single targeted verification command once/);
    assert.match(prompt, /full verification gate/);
    assert.match(prompt, /single chained command/);
    assert.match(prompt, /do not spawn nested subagents/i);
    assert.match(prompt, /Do not list changed files/i);
    assert.match(prompt, /Fix the bug\.$/);
  }
});

test("explorer hints push parallel reads and reviewer hints enforce fast focused diff review", () => {
  const explorer = composeExecutionPrompt("explorer", "Map the code.", "[Role: X]", {
    env: {},
  });
  assert.match(explorer, /4-8 parallel file reads/);
  assert.match(explorer, /concisely/);
  assert.doesNotMatch(explorer, /full verification gate/);

  const reviewer = composeExecutionPrompt("reviewer", "Review the diff.", "[Role: R]", {
    env: {},
  });
  assert.match(reviewer, /focused diff review/i);
  assert.match(reviewer, /<=90 seconds/);
  assert.match(reviewer, /<=8 tool calls/);
  assert.match(reviewer, /git diff.*once/);
  assert.match(reviewer, /APPROVE/);
  assert.doesNotMatch(reviewer, /full verification gate/);
});

test("hints are stable per role so the prompt prefix stays cacheable", () => {
  assert.equal(
    executionEfficiencyPreamble("implementer"),
    executionEfficiencyPreamble("tester"),
  );
  assert.equal(
    executionEfficiencyPreamble("explorer"),
    executionEfficiencyPreamble("explorer"),
  );
  assert.equal(
    executionEfficiencyPreamble("reviewer"),
    executionEfficiencyPreamble("reviewer"),
  );
  assert.notEqual(
    executionEfficiencyPreamble("explorer"),
    executionEfficiencyPreamble("reviewer"),
  );
});

test("BRAWN_EXECUTION_HINTS disables the hint block", () => {
  for (const value of ["0", "false", "off", "no", " FALSE "]) {
    const prompt = composeExecutionPrompt("implementer", "Do it.", ROLE, {
      env: { [EXECUTION_HINTS_ENV]: value },
    });
    assert.equal(prompt, `${ROLE}\n\nDo it.`);
    assert.equal(executionHintsEnabled({ [EXECUTION_HINTS_ENV]: value }), false);
  }
  for (const value of ["1", "true", "on", ""]) {
    assert.equal(executionHintsEnabled({ [EXECUTION_HINTS_ENV]: value }), true);
  }
});

test("resumed prompts keep the hint block without repeating the role preamble", () => {
  const prompt = composeExecutionPrompt("reviewer", "Re-check.", "[Role: X]", {
    resume: true,
    env: {},
  });
  assert.ok(prompt.startsWith("[Execution Efficiency]"));
  assert.doesNotMatch(prompt, /\[Role:/);
  assert.match(prompt, /Re-check\.$/);
});

test("a hint block never becomes the user-visible task title", () => {
  const full = composeExecutionPrompt("implementer", "Implement the parser.", ROLE, {
    env: {},
  });
  assert.equal(conciseTitleFromPrompt(full), "Implement the parser.");

  const resumed = composeExecutionPrompt("explorer", "Map the parser.", "", {
    resume: true,
    env: {},
  });
  assert.equal(conciseTitleFromPrompt(resumed), "Map the parser.");
});

test("dispatch writes the role hint prefix and resolves the explorer effort", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-dispatch-hints-"));
  const project = path.join(base, "project");
  fs.mkdirSync(project, { recursive: true });
  try {
    let capturedPrompt = "";
    let capturedExtras: CliBuildExtras | undefined;
    const manager = new JobManager(path.join(base, "state"), {
      env: {
        BRAWN_DSH_REASONING_EFFORT: "high",
        BRAWN_DSH_EXPLORER_REASONING_EFFORT: "low",
      },
      buildCliCommand: (_executor, prompt, _cwd, _mode, _last, _model, _session, _git, _wt, _env, extras) => {
        capturedPrompt = prompt;
        capturedExtras = extras;
        return [[process.execPath, "-e", "process.exit(0)"], null];
      },
    });
    const job = await manager.dispatchTask({
      executor: "dsh",
      prompt: "Implement the parser.",
      cwd: project,
      role: "explorer",
    });
    assert.equal(capturedExtras?.role, "explorer");
    assert.equal(capturedExtras?.reasoningEffort, "low");
    assert.match(capturedPrompt, /4-8 parallel file reads/);
    assert.match(capturedPrompt, /Implement the parser\.$/);
    const promptFile = path.join(String(job.log_dir), "prompt.txt");
    assert.equal(fs.readFileSync(promptFile, "utf8"), capturedPrompt);
    await manager.waitOrPoll([job.job_id], 5);

    const overrideJob = await manager.dispatchTask({
      executor: "codex",
      prompt: "Quick targeted fix.",
      cwd: project,
      role: "implementer",
      reasoningEffort: "medium",
    });
    assert.equal(capturedExtras?.reasoningEffort, "medium");
    assert.equal(manager.loadMeta(overrideJob.job_id).reasoning_effort, "medium");
    await manager.waitOrPoll([overrideJob.job_id], 5);
  } finally {
    rmWithRetry(base);
  }
});

