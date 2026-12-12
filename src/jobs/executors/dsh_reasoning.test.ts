import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as dsh from "../dsh";
import { dshAdapter } from "./dsh";
import { buildCliCommand } from "./registry";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("inherit emits no effort override in the dsh patch", () => {
  assert.equal(
    dsh.buildDshAgentPatch({ reasoningEffort: "inherit" }),
    null,
  );
  assert.equal(
    dsh.buildDshAgentPatch({ reasoningEffort: null }),
    null,
  );
  assert.equal(dsh.buildDshAgentPatch({ reasoningEffort: "bogus" }), null);
});

test("a selected effort writes the dsh 0.2.2 agent-default-model field", () => {
  assert.equal(
    dsh.buildDshAgentPatch({ reasoningEffort: "low" }),
    "- id: agent-default-model\n  config:\n    reasoningEffort: \"low\"\n",
  );
  assert.equal(
    dsh.buildDshAgentPatch({
      model: "magpie::auto/deepseek-v4.1-flash",
      reasoningEffort: "max",
    }),
    "- id: agent-default-model\n  config:\n    provider: \"magpie\"\n    model: \"auto/deepseek-v4.1-flash\"\n    reasoningEffort: \"max\"\n",
  );
  // A model-only patch still exists and never gains a reasoningEffort key.
  const modelOnly = dsh.buildDshAgentPatch({
    model: "deepseek-flash",
    reasoningEffort: "inherit",
  });
  assert.equal(
    modelOnly,
    "- id: agent-default-model\n  config:\n    model: \"deepseek-flash\"\n",
  );
  assert.doesNotMatch(modelOnly ?? "", /reasoningEffort/);
});

test("dsh spawn args omit --patch when effort is inherit and add it otherwise", () => {
  const dir = tmp("geminiron-dsh-exec-");
  try {
    const lastMsgPath = path.join(dir, "last_message.md");
    const env = { GEMINIRON_DSH_BIN: process.execPath };

    const [inheritCmd] = dshAdapter.buildCommand({
      prompt: "do it",
      effectiveCwd: dir,
      mode: "read_only",
      lastMsgPath,
      env,
      reasoningEffort: "inherit",
    });
    assert.equal(inheritCmd.includes("--patch"), false);
    assert.equal(fs.existsSync(path.join(dir, "dsh-model-patch.yml")), false);

    const [lowCmd, stdin] = dshAdapter.buildCommand({
      prompt: "do it",
      effectiveCwd: dir,
      mode: "read_only",
      lastMsgPath,
      env,
      reasoningEffort: "low",
    });
    const patchIndex = lowCmd.indexOf("--patch");
    assert.ok(patchIndex > 0);
    const patchPath = lowCmd[patchIndex + 1];
    assert.equal(patchPath, path.join(dir, "dsh-model-patch.yml"));
    assert.equal(
      fs.readFileSync(patchPath, "utf8"),
      "- id: agent-default-model\n  config:\n    reasoningEffort: \"low\"\n",
    );
    assert.equal(stdin, "do it");
  } finally {
    cleanup(dir);
  }
});

test("the default CLI builder forwards the resolved effort to dsh", () => {
  const dir = tmp("geminiron-dsh-registry-");
  try {
    const [cmd] = buildCliCommand(
      "dsh",
      "do it",
      dir,
      "read_only",
      path.join(dir, "last_message.md"),
      null,
      null,
      false,
      null,
      { GEMINIRON_DSH_BIN: process.execPath },
      { role: "explorer", reasoningEffort: "high" },
    );
    const patchIndex = cmd.indexOf("--patch");
    assert.ok(patchIndex > 0);
    assert.match(
      fs.readFileSync(cmd[patchIndex + 1], "utf8"),
      /reasoningEffort: "high"/,
    );
  } finally {
    cleanup(dir);
  }
});
