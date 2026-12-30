import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as dsh from "../dsh";
import { dshAdapter } from "./dsh";
import { buildCliCommand } from "./registry";
import { rmWithRetry } from "../../shared/utils";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  rmWithRetry(dir);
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

test("dsh spawn args omit --patch when no profile provider/model can anchor an effort", () => {
  const dir = tmp("brawn-dsh-exec-");
  try {
    const lastMsgPath = path.join(dir, "last_message.md");
    const env = {
      HOME: dir,
      BRAWN_DSH_BIN: process.execPath,
      BRAWN_DSH_PROFILE: "headless",
    };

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

    const profileDir = path.join(dir, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: deepseek-official",
        "    model: deepseek-chat",
        "",
      ].join("\n"),
      "utf8",
    );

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
    assert.equal(
      fs.readFileSync(lowCmd[patchIndex + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "deepseek-official"',
        '    model: "deepseek-chat"',
        '    reasoningEffort: "low"',
        "",
      ].join("\n"),
    );
    assert.equal(stdin, "do it");
  } finally {
    cleanup(dir);
  }
});

test("the default CLI builder forwards the resolved effort to dsh", () => {
  const dir = tmp("brawn-dsh-registry-");
  try {
    const profileDir = path.join(dir, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-chat\n",
      "utf8",
    );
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
      { HOME: dir, BRAWN_DSH_BIN: process.execPath },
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

test("reviewer medium effort maps to low when the selected dsh model only supports low/high/max", () => {
  const dir = tmp("brawn-dsh-reviewer-effort-");
  try {
    const profileDir = path.join(dir, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: magpie",
        '    model: "auto/deepseek-v4.1-flash"',
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      magpie:",
        "        models:",
        '          - id: auto/deepseek-v4.1-flash',
        "            reasoningEfforts:",
        "              low: low",
        "              high: high",
        "              max: max",
        "",
      ].join("\n"),
      "utf8",
    );
    const [cmd] = buildCliCommand(
      "dsh",
      "review",
      dir,
      "read_only",
      path.join(dir, "last_message.md"),
      null,
      null,
      false,
      null,
      { HOME: dir, BRAWN_DSH_BIN: process.execPath },
      { role: "reviewer", reasoningEffort: "medium" },
    );
    const patchIndex = cmd.indexOf("--patch");
    assert.ok(patchIndex > 0);
    assert.equal(
      fs.readFileSync(cmd[patchIndex + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "magpie"',
        '    model: "auto/deepseek-v4.1-flash"',
        '    reasoningEffort: "low"',
        "",
      ].join("\n"),
    );
  } finally {
    cleanup(dir);
  }
});
