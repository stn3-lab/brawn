import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "vitest";

import { JobManager } from "./manager";
import { loadAgentProfiles, resolveAgentProfile } from "./profiles";
import { rmWithRetry } from "../shared/utils";

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    rmWithRetry(dir);
  }
});

function writeProfileJson(stateDir: string, filename: string, content: unknown): void {
  const profilesDir = path.join(stateDir, "profiles");
  fs.mkdirSync(profilesDir, { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(path.join(profilesDir, filename), text, "utf8");
}

describe("AgentProfile registry", () => {
  it("loads built-in defaults and exports loaders from jobs.ts", () => {
    const builtins = loadAgentProfiles();
    assert.ok(builtins.length >= 4);
    assert.equal(loadAgentProfiles().length, builtins.length);

    const dshProfile = resolveAgentProfile("dsh-implementer");
    assert.ok(dshProfile);
    assert.equal(dshProfile.harness, "dsh");
    assert.equal(resolveAgentProfile("claude-reviewer")?.harness, "claude");
    assert.equal(resolveAgentProfile("does-not-exist"), null);
  });

  it("loads valid JSON profiles from <stateDir>/profiles, supports overrides, and ignores malformed files", () => {
    const stateDir = makeTempDir("brawn-profiles-");

    // Valid custom standard profile
    writeProfileJson(stateDir, "security-auditor.json", {
      id: "security-auditor",
      label: "Security Auditor",
      harness: "claude",
      model: "claude-opus-4-6",
      reasoning_effort: "high",
      system_prompt: "Audit strictly for OWASP Top 10 and auth bypasses.",
      skills: ["security-review", "threat-modeling", "security-review"],
      allowed_paths: ["src/auth/", "src/guard/"],
    });

    // Valid ACP profile
    writeProfileJson(stateDir, "custom-acp.json", {
      id: "custom-acp",
      label: "Custom ACP Agent",
      harness: "acp",
      acp_command: process.execPath,
      acp_args: ["-e", "process.exit(0)"],
      model: "acp-model-1",
    });

    // Override a built-in profile id
    writeProfileJson(stateDir, "override-dsh.json", {
      id: "dsh-implementer",
      label: "Custom DSH Implementer",
      harness: "dsh",
      reasoning_effort: "high",
    });

    // Malformed / invalid files that MUST be safely ignored
    writeProfileJson(stateDir, "01-bad-json.json", "{ broken json");
    writeProfileJson(stateDir, "02-not-object.json", ["not", "an", "object"]);
    writeProfileJson(stateDir, "03-missing-label.json", { id: "no-label", harness: "dsh" });
    writeProfileJson(stateDir, "04-bad-harness.json", {
      id: "bad-harness",
      label: "Bad",
      harness: "unknown-engine",
    });
    writeProfileJson(stateDir, "05-acp-no-cmd.json", {
      id: "acp-no-cmd",
      label: "Broken ACP",
      harness: "acp",
    });
    writeProfileJson(stateDir, "06-bad-effort.json", {
      id: "bad-effort",
      label: "Bad Effort",
      harness: "codex",
      reasoning_effort: "turbo",
    });
    writeProfileJson(stateDir, "07-bad-skills.json", {
      id: "bad-skills",
      label: "Bad Skills",
      harness: "dsh",
      skills: [123],
    });
    writeProfileJson(stateDir, "ignored.txt", "not a json file");
    fs.mkdirSync(path.join(stateDir, "profiles", "nested.json"), { recursive: true });

    const profiles = loadAgentProfiles(stateDir);
    const ids = new Set(profiles.map((p) => p.id));
    assert.ok(ids.has("security-auditor"));
    assert.ok(ids.has("custom-acp"));
    assert.ok(ids.has("dsh-implementer"));
    assert.equal(ids.has("no-label"), false);
    assert.equal(ids.has("bad-harness"), false);
    assert.equal(ids.has("acp-no-cmd"), false);
    assert.equal(ids.has("bad-effort"), false);
    assert.equal(ids.has("bad-skills"), false);

    const auditor = resolveAgentProfile("security-auditor", stateDir);
    assert.ok(auditor);
    assert.equal(auditor.harness, "claude");
    assert.equal(auditor.model, "claude-opus-4-6");
    assert.equal(auditor.reasoning_effort, "high");
    assert.deepEqual(auditor.skills, ["security-review", "threat-modeling"]);
    assert.deepEqual(auditor.allowed_paths, ["src/auth/", "src/guard/"]);

    const overridden = resolveAgentProfile("dsh-implementer", stateDir);
    assert.equal(overridden?.label, "Custom DSH Implementer");
    assert.equal(overridden?.reasoning_effort, "high");

    const acpProf = resolveAgentProfile("custom-acp", stateDir);
    assert.equal(acpProf?.harness, "acp");
    assert.equal(acpProf?.acp_command, process.execPath);
    assert.deepEqual(acpProf?.acp_args, ["-e", "process.exit(0)"]);
  });

  it("wires profile into dispatchTask and lets explicit caller overrides win", async () => {
    const stateDir = makeTempDir("brawn-profile-dispatch-");
    const workDir = makeTempDir("brawn-profile-cwd-");

    writeProfileJson(stateDir, "ui-specialist.json", {
      id: "ui-specialist",
      label: "UI Specialist",
      harness: "claude",
      model: "claude-sonnet-4-5",
      reasoning_effort: "high",
      system_prompt: "You specialize in accessible TypeScript UI components.",
      skills: ["modern-web-guidance", "css-architecture"],
      allowed_paths: ["ui/src/"],
    });

    const captured: Array<{
      executor: string;
      prompt: string;
      model: string | null;
      reasoningEffort?: string;
    }> = [];

    const manager = new JobManager(stateDir, {
      probeCapabilities: () => ({
        dsh: true,
        claude: true,
        codex: true,
        agy: true,
        agentapi: false,
      }),
      buildCliCommand: (
        executor,
        prompt,
        _cwd,
        _mode,
        _lastMsgPath,
        model,
        _resumeSessionId,
        _isGit,
        _worktreePath,
        _env,
        extras,
      ) => {
        captured.push({
          executor,
          prompt,
          model: model ?? null,
          reasoningEffort: extras?.reasoningEffort,
        });
        return [[process.execPath, "-e", "process.exit(0)"], null];
      },
    });

    // 1. Dispatch using profile defaults
    const job1 = await manager.dispatchTask({
      profile: "ui-specialist",
      prompt: "Build the modal dialog",
      cwd: workDir,
    });
    const meta1 = manager.loadMeta(job1.job_id);
    assert.equal(job1.executor, "claude");
    assert.equal(job1.profile, "ui-specialist");
    assert.equal(meta1.executor, "claude");
    assert.equal(meta1.profile, "ui-specialist");
    assert.equal(meta1.model, "claude-sonnet-4-5");
    assert.equal(meta1.reasoning_effort, "high");
    assert.deepEqual(meta1.allowed_paths, ["ui/src"]);
    assert.equal(captured[0].executor, "claude");
    assert.equal(captured[0].model, "claude-sonnet-4-5");
    assert.equal(captured[0].reasoningEffort, "high");
    assert.ok(
      captured[0].prompt.includes("You specialize in accessible TypeScript UI components."),
    );
    assert.ok(captured[0].prompt.includes("- modern-web-guidance"));
    assert.ok(captured[0].prompt.includes("- css-architecture"));
    assert.ok(captured[0].prompt.endsWith("Build the modal dialog"));

    // 2. Dispatch with explicit caller overrides (every override must win)
    const job2 = await manager.dispatchTask({
      profile: "ui-specialist",
      executor: "codex",
      model: "gpt-5-codex",
      reasoningEffort: "low",
      allowedPaths: ["src/jobs/"],
      prompt: "Refactor job runner",
      cwd: workDir,
    });
    const meta2 = manager.loadMeta(job2.job_id);
    assert.equal(meta2.executor, "codex");
    assert.equal(meta2.model, "gpt-5-codex");
    assert.equal(meta2.reasoning_effort, "low");
    assert.deepEqual(meta2.allowed_paths, ["src/jobs"]);
    assert.equal(captured[1].executor, "codex");
    assert.equal(captured[1].model, "gpt-5-codex");
    assert.equal(captured[1].reasoningEffort, "low");
    // Profile system_prompt still applies even when executor/model are overridden
    assert.ok(
      captured[1].prompt.includes("You specialize in accessible TypeScript UI components."),
    );

    // 3. Unknown profile throws an actionable error
    await assert.rejects(
      () =>
        manager.dispatchTask({
          profile: "non-existent-profile",
          prompt: "hello",
          cwd: workDir,
        }),
      /Unknown agent profile 'non-existent-profile'/,
    );

    await manager.waitOrPoll([job1.job_id, job2.job_id], 10);
  });

  it("dispatches and resumes an ACP profile end-to-end through JobManager", async () => {
    const stateDir = makeTempDir("brawn-acp-profile-state-");
    const workDir = makeTempDir("brawn-acp-profile-cwd-");
    const serverScript = path.join(workDir, "mini-acp.cjs");

    fs.writeFileSync(
      serverScript,
      `
"use strict";
const readline = require("node:readline");
let sid = "acp-prof-sess-1";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
  } else if (msg.method === "session/load") {
    sid = msg.params.sessionId;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
  } else if (msg.method === "session/prompt") {
    const txt = msg.params.prompt[0].text;
    const tag = txt.includes("Follow up") ? "resumed" : "fresh";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ACP-" + tag + "-ok" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    writeProfileJson(stateDir, "mini-acp.json", {
      id: "mini-acp",
      label: "Mini ACP",
      harness: "acp",
      acp_command: process.execPath,
      acp_args: [serverScript],
      system_prompt: "Always respond concisely.",
    });

    const manager = new JobManager(stateDir, {
      probeCapabilities: () => ({
        dsh: true,
        claude: true,
        codex: true,
        agy: true,
        agentapi: false,
      }),
    });

    const first = await manager.dispatchTask({
      profile: "mini-acp",
      prompt: "Initial task",
      cwd: workDir,
    });
    await manager.waitOrPoll([first.job_id], 10);

    const firstMeta = manager.loadMeta(first.job_id);
    assert.equal(firstMeta.status, "completed");
    assert.equal(firstMeta.session_id, "acp-prof-sess-1");
    assert.equal(fs.readFileSync(firstMeta.last_msg_path, "utf8"), "ACP-fresh-ok");

    const resumed = await manager.resumeTask(first.job_id, "Follow up");
    await manager.waitOrPoll([resumed.job_id], 10);

    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.status, "completed");
    assert.equal(resumedMeta.session_id, "acp-prof-sess-1");
    assert.equal(fs.readFileSync(resumedMeta.last_msg_path, "utf8"), "ACP-resumed-ok");
  });
});
