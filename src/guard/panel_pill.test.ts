import { beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PLUGIN_ROOT } from "../../tests/helpers/pluginRoot";
import { evaluateHookPayload } from "../../src/guard/hook_guard";
import { clearCapabilityCache } from "../../src/jobs/capabilities";
import {
  PANEL_PILL_MARKDOWN,
  writePanelPresence,
} from "../../src/shared/panel_pill";
import { updateUnifiedSettings } from "../../src/shared/settings";

const GUARD = path.join(PLUGIN_ROOT, "dist", "hook-guard.mjs");
const PILL = PANEL_PILL_MARKDOWN;
const CONVERSATION = "aaaaaaaa-1111-4111-8111-111111111111";
const OTHER = "bbbbbbbb-2222-4222-8222-222222222222";

beforeAll(() => {
  if (!fs.existsSync(GUARD)) {
    const result = spawnSync(
      process.execPath,
      [path.join(PLUGIN_ROOT, "scripts", "build.mjs")],
      { cwd: PLUGIN_ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  }
});

function tmp(prefix = "brawn-panel-pill-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

async function run(
  value: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAWN_DAEMON_MODE;
  delete env.BRAWN_AUTO_OPEN_PANEL;
  Object.assign(env, envOverrides);
  return evaluateHookPayload(value, env);
}

function runAsync(
  value: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAWN_DAEMON_MODE;
  delete env.BRAWN_AUTO_OPEN_PANEL;
  Object.assign(env, envOverrides);
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [GUARD],
      { encoding: "utf8", timeout: 20000, env },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`hook failed: ${error.message}\n${stderr}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout || "{}") as Record<string, any>);
        } catch {
          reject(new Error(`unparsable hook output: ${stdout}`));
        }
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(value));
  });
}

function writeDeadDaemon(stateDir: string, mode: "sidecar" | "standalone"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    `${JSON.stringify({
      pid: process.pid + 1_000_000,
      port: 12345,
      token: "dead-daemon-token",
      mode,
      version: "0.2.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    })}\n`,
  );
}

function writeDaemonMode(stateDir: string, mode: "sidecar" | "standalone"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    `${JSON.stringify({
      pid: process.pid,
      port: 12345,
      token: "panel-pill-token",
      mode,
      version: "0.2.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    })}\n`,
  );
}

function writeConfig(stateDir: string, config: Record<string, unknown>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    `${JSON.stringify(config)}\n`,
  );
}

function writeJob(
  stateDir: string,
  jobId: string,
  status: string,
  conversationId: string,
): void {
  const dir = path.join(stateDir, "jobs", jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    `${JSON.stringify({
      job_id: jobId,
      status,
      origin_conversation_id: conversationId,
    })}\n`,
  );
}

function preInvocation(
  conversationId: string,
  prompt = "continue",
  extra: Record<string, unknown> = {},
): Record<string, any> {
  return {
    hookEventName: "PreInvocation",
    conversationId,
    prompt,
    ...extra,
  };
}

function stopEvent(
  conversationId: string,
  fullyIdle: boolean,
): Record<string, any> {
  return {
    hookEventName: "Stop",
    conversationId,
    fullyIdle,
  };
}

function appendTranscriptUserInput(
  artifactDir: string,
  stepIndex: number,
  content: string,
): void {
  const logDir = path.join(artifactDir, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  fs.appendFileSync(
    path.join(logDir, "transcript.jsonl"),
    `${JSON.stringify({
      step_index: stepIndex,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content,
    })}\n`,
    "utf8",
  );
}

function expectedPill(): Record<string, unknown> {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: { user_markdown: PILL },
        },
      },
    ],
  };
}

function makeFakeExecutable(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  const script =
    process.platform === "win32"
      ? "@echo off\r\necho 1.0.0\r\n"
      : "#!/bin/sh\necho 1.0.0\n";
  fs.writeFileSync(target, script, { mode: 0o755 });
}

test("sidecar PreInvocation injects the pill whenever an active job exists and the panel is closed", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-aa11", "running", CONVERSATION);
    const env = { PLUGIN_DATA: stateDir };

    // Panel not open -> injects zero-token pill.
    const first = await run(preInvocation(CONVERSATION), env);
    assert.deepEqual(Object.keys(first), ["injectSteps"]);
    assert.deepEqual(first, expectedPill());

    // No one-shot lockout: after the turn ends (Stop fullyIdle: true), if the
    // panel is still closed on the next turn, pill still injects.
    await run(stopEvent(CONVERSATION, true), env);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());

    // Once panel_presence.json reports this conversation open, stay silent.
    await run(stopEvent(CONVERSATION, true), env);
    writePanelPresence(stateDir, {
      clients: { [CONVERSATION]: 1 },
      total_clients: 1,
    });
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});

    // When the user closes the panel while the job is still running, pill resumes.
    await run(stopEvent(CONVERSATION, true), env);
    writePanelPresence(stateDir, { clients: {}, total_clients: 0 });
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());

    // Once the job reaches a terminal state, stay silent even with panel closed.
    await run(stopEvent(CONVERSATION, true), env);
    writeJob(stateDir, "dsh-101010-aa11", "completed", CONVERSATION);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("CLI PreInvocation emits the sidecar pill when active job exists and panel is closed", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-cli1", "queued", CONVERSATION);
    const output = await runAsync(preInvocation(CONVERSATION), {
      PLUGIN_DATA: stateDir,
      BRAWN_DAEMON_MODE: "sidecar",
    });
    assert.deepEqual(output, expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("stale panel_presence.json from a dead daemon_pid is ignored", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-dead", "running", CONVERSATION);
    writePanelPresence(
      stateDir,
      { clients: { [CONVERSATION]: 1 }, total_clients: 1 },
      { daemonPid: process.pid + 1_000_000 },
    );

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      expectedPill(),
    );
  } finally {
    cleanup(stateDir);
  }
});

test("presence and running jobs are scoped per conversation", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-conv", "running", CONVERSATION);
    // Panel is open for OTHER, not for CONVERSATION.
    writePanelPresence(stateDir, {
      clients: { [OTHER]: 1 },
      total_clients: 1,
    });
    const env = { PLUGIN_DATA: stateDir };

    // OTHER has no active job -> silent.
    assert.deepEqual(await run(preInvocation(OTHER), env), {});
    // CONVERSATION has an active job and is NOT open -> injects pill.
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("BRAWN_AUTO_OPEN_PANEL=0 and standalone mode suppress the sidecar pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-off1", "running", CONVERSATION);

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), {
        PLUGIN_DATA: stateDir,
        BRAWN_AUTO_OPEN_PANEL: "0",
      }),
      {},
    );

    writeDaemonMode(stateDir, "standalone");
    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      {},
    );
  } finally {
    cleanup(stateDir);
  }
});

test("legacy auto_open_panel=false in config.json does not suppress the presence-aware sidecar pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeConfig(stateDir, { auto_open_panel: false });
    writeJob(stateDir, "dsh-101010-cfg1", "running", CONVERSATION);

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      expectedPill(),
    );
  } finally {
    cleanup(stateDir);
  }
});

test("safe non-UUID conversation ids work and unsafe ids never inject", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const safeId = "session_42";
    writeJob(stateDir, "dsh-101010-safe", "running", safeId);
    const env = { PLUGIN_DATA: stateDir };

    assert.deepEqual(await run(preInvocation(safeId), env), expectedPill());
    assert.deepEqual(await run(preInvocation("../escape"), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("a stale daemon.json from a dead PID never injects unless BRAWN_DAEMON_MODE overrides it", async () => {
  const stateDir = tmp();
  try {
    writeDeadDaemon(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-stale", "running", CONVERSATION);

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      {},
    );
    assert.deepEqual(
      await run(preInvocation(CONVERSATION), {
        PLUGIN_DATA: stateDir,
        BRAWN_DAEMON_MODE: "sidecar",
      }),
      expectedPill(),
    );
  } finally {
    cleanup(stateDir);
  }
});

test("bare /brawn injects brief first-run guidance + sidecar pill, while /brawn <task> skips onboarding chatter", async () => {
  const stateDirTask = tmp("brawn-slash-task-");
  const stateDirBare = tmp("brawn-slash-bare-");
  const binDir = tmp("brawn-slash-bin-");
  const emptyHome = tmp("brawn-slash-home-");
  try {
    clearCapabilityCache();
    makeFakeExecutable(binDir, "codex");

    for (const dir of [stateDirTask, stateDirBare]) {
      writeDaemonMode(dir, "sidecar");
      updateUnifiedSettings(
        dir,
        { default_executor: "codex", disabled_executors: ["dsh", "claude", "agy"] },
        { env: {} },
      );
    }

    const baseEnv = {
      PATH: binDir,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    };

    // `/brawn fix tests` (task attached) must NOT inject chat onboarding chatter.
    const withTask = await run(preInvocation(CONVERSATION, "/brawn fix tests"), {
      ...baseEnv,
      PLUGIN_DATA: stateDirTask,
    });
    const taskTexts = (withTask.injectSteps ?? []).map(
      (step: any) => step.systemMessage?.systemMessage ?? "",
    );
    assert.ok(
      taskTexts.every((text: string) => !text.includes("[Brawn First-Run Onboarding]")),
      `task-attached /brawn must not inject onboarding chatter: ${JSON.stringify(withTask)}`,
    );

    // Bare `/brawn` gets brief first-run guidance + clickable sidecar pill when panel is closed.
    const bare = await run(preInvocation(CONVERSATION, "/brawn"), {
      ...baseEnv,
      PLUGIN_DATA: stateDirBare,
    });
    const bareSteps = bare.injectSteps ?? [];
    const combinedText = bareSteps
      .map((step: any) => step.systemMessage?.systemMessage ?? "")
      .join("\n");
    assert.match(combinedText, /\[Brawn First-Run Onboarding\]/);
    assert.ok(
      bareSteps.some((step: any) => step.systemMessage?.metadata?.user_markdown === PILL),
      `bare /brawn should include sidecar pill when panel is closed: ${JSON.stringify(bare)}`,
    );

    // Bare `/brawn` when panel IS open does not duplicate the pill.
    await run(stopEvent(CONVERSATION, true), {
      ...baseEnv,
      PLUGIN_DATA: stateDirBare,
    });
    writePanelPresence(stateDirBare, {
      clients: { [CONVERSATION]: 1 },
      total_clients: 1,
    });
    const bareOpen = await run(preInvocation(CONVERSATION, "/brawn"), {
      ...baseEnv,
      PLUGIN_DATA: stateDirBare,
    });
    assert.equal(
      (bareOpen.injectSteps ?? []).some(
        (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
      ),
      false,
    );
  } finally {
    clearCapabilityCache();
    cleanup(stateDirTask);
    cleanup(stateDirBare);
    cleanup(binDir);
    cleanup(emptyHome);
  }
});

test("0-agent /brawn guidance includes the sidecar cockpit link and pill in sidecar mode", async () => {
  const stateDir = tmp("brawn-zero-sidecar-");
  const emptyDir = tmp("brawn-zero-empty-");
  try {
    clearCapabilityCache();
    writeDaemonMode(stateDir, "sidecar");
    const env = {
      PLUGIN_DATA: stateDir,
      PATH: emptyDir,
      HOME: emptyDir,
      USERPROFILE: emptyDir,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
      BRAWN_DSH_BIN: "",
      DSH_BIN: "",
      BRAWN_AGY_BIN: "",
    };

    const result = await run(preInvocation(CONVERSATION, "/brawn"), env);
    const steps = result.injectSteps ?? [];
    assert.ok(steps.length >= 2, JSON.stringify(result));
    const guidance = String(steps[0]?.systemMessage?.systemMessage ?? "");
    assert.match(guidance, /No Local Agents Available/);
    assert.ok(guidance.includes(PILL), `guidance must include sidecar link: ${guidance}`);
    assert.ok(
      steps.some((step: any) => step.systemMessage?.metadata?.user_markdown === PILL),
      "should also attach zero-token pill step when sidecar panel is not open",
    );
  } finally {
    clearCapabilityCache();
    cleanup(stateDir);
    cleanup(emptyDir);
  }
});

test("deduplicates sidecar pill to at most once per turn across invocationNum > 0, subagent wakeups, and Stop(fullyIdle: false)", async () => {
  const stateDir = tmp("brawn-pill-dedup-");
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-dedup", "running", CONVERSATION);
    const env = { PLUGIN_DATA: stateDir };

    // First invocationNum: 0 in the turn emits the pill once.
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "continue", { invocationNum: 0 }), env),
      expectedPill(),
    );

    // Subsequent tool-loop steps (invocationNum > 0) and subagent wakeup (invocationNum: 0)
    // before Stop(fullyIdle: true) stay silent.
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "continue", { invocationNum: 1 }), env),
      {},
    );
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "continue", { invocation_num: 2 }), env),
      {},
    );
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "subagent reply", { invocationNum: 0 }), env),
      {},
    );

    // Stop(fullyIdle: false) must NOT reset the turn pill lock.
    await run(stopEvent(CONVERSATION, false), env);
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "subagent reply 2", { invocationNum: 0 }), env),
      {},
    );

    // Stop(fullyIdle: true) resets the lock so the next turn emits the pill once again.
    await run(stopEvent(CONVERSATION, true), env);
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "next turn", { invocationNum: 0 }), env),
      expectedPill(),
    );
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "next turn subagent", { invocationNum: 0 }), env),
      {},
    );
  } finally {
    cleanup(stateDir);
  }
});

test("new USER_INPUT step_index resets the turn pill lock even when a prior Stop was missed", async () => {
  const stateDir = tmp("brawn-pill-step-");
  const artifactDir = tmp("brawn-pill-brain-");
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-step", "running", CONVERSATION);
    const env = { PLUGIN_DATA: stateDir };

    appendTranscriptUserInput(artifactDir, 1, "first human prompt");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Same step_index inside the same turn stays silent.
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );

    // Missed Stop, but a genuinely newer USER_INPUT step_index arrives -> resets lock once.
    appendTranscriptUserInput(artifactDir, 5, "second human prompt");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Repeated invocation on the new step_index stays silent.
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );
  } finally {
    cleanup(stateDir);
    cleanup(artifactDir);
  }
});

test("bare /brawn does not double-emit a pill when an active job exists or on repeated PreInvocation in the same turn", async () => {
  const stateDir = tmp("brawn-bare-dedup-");
  const binDir = tmp("brawn-bare-bin-");
  const emptyHome = tmp("brawn-bare-home-");
  try {
    clearCapabilityCache();
    makeFakeExecutable(binDir, "codex");
    writeDaemonMode(stateDir, "sidecar");
    updateUnifiedSettings(
      stateDir,
      { default_executor: "codex", disabled_executors: ["dsh", "claude", "agy"] },
      { env: {} },
    );
    const env = {
      PLUGIN_DATA: stateDir,
      PATH: binDir,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    };

    // Even with no active job, bare /brawn marks the turn pill emitted so a
    // second PreInvocation in the same turn never emits another pill.
    const first = await run(preInvocation(CONVERSATION, "/brawn", { invocationNum: 0 }), env);
    const firstPills = (first.injectSteps ?? []).filter(
      (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
    );
    assert.equal(firstPills.length, 1);

    const repeat = await run(preInvocation(CONVERSATION, "/brawn", { invocationNum: 0 }), env);
    const repeatPills = (repeat.injectSteps ?? []).filter(
      (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
    );
    assert.equal(repeatPills.length, 0);

    // On a new turn with an active job, bare /brawn + buildPreInvocationInjection
    // still emits exactly one pill (not two).
    await run(stopEvent(CONVERSATION, true), env);
    writeJob(stateDir, "dsh-101010-bare", "running", CONVERSATION);
    const withJob = await run(preInvocation(CONVERSATION, "/brawn", { invocationNum: 0 }), env);
    const withJobPills = (withJob.injectSteps ?? []).filter(
      (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
    );
    assert.equal(withJobPills.length, 1);

    const withJobRepeat = await run(
      preInvocation(CONVERSATION, "subagent wakeup", { invocationNum: 0 }),
      env,
    );
    assert.deepEqual(withJobRepeat, {});
  } finally {
    clearCapabilityCache();
    cleanup(stateDir);
    cleanup(binDir);
    cleanup(emptyHome);
  }
});

test("non-bare /brawn <prompt> with 0 jobs and closed panel emits 1 pill on invNum 0 and 0 on invNum 1", async () => {
  const stateDir = tmp("brawn-nonbare-pill-");
  const binDir = tmp("brawn-nonbare-bin-");
  const emptyHome = tmp("brawn-nonbare-home-");
  try {
    clearCapabilityCache();
    makeFakeExecutable(binDir, "codex");
    writeDaemonMode(stateDir, "sidecar");
    updateUnifiedSettings(
      stateDir,
      { default_executor: "codex", disabled_executors: ["dsh", "claude", "agy"] },
      { env: {} },
    );
    const env = {
      PLUGIN_DATA: stateDir,
      PATH: binDir,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    };

    const first = await run(
      preInvocation(CONVERSATION, "/brawn fix tests", { invocationNum: 0 }),
      env,
    );
    const firstPills = (first.injectSteps ?? []).filter(
      (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
    );
    assert.equal(firstPills.length, 1);

    // Mid-turn job dispatch on invNum 1 must NOT emit a second pill.
    writeJob(stateDir, "dsh-101010-nonbare", "running", CONVERSATION);
    const second = await run(
      preInvocation(CONVERSATION, "continue", { invocationNum: 1 }),
      env,
    );
    assert.deepEqual(second, {});

    // When panel IS open, non-bare /brawn <prompt> emits no pill.
    await run(stopEvent(CONVERSATION, true), env);
    writeJob(stateDir, "dsh-101010-nonbare", "completed", CONVERSATION);
    writePanelPresence(stateDir, {
      clients: { [CONVERSATION]: 1 },
      total_clients: 1,
    });
    const openResult = await run(
      preInvocation(CONVERSATION, "/brawn fix another test", { invocationNum: 0 }),
      env,
    );
    const openPills = (openResult.injectSteps ?? []).filter(
      (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
    );
    assert.equal(openPills.length, 0);
  } finally {
    clearCapabilityCache();
    cleanup(stateDir);
    cleanup(binDir);
    cleanup(emptyHome);
  }
});

test("non-slash turn starting with 0 jobs then dispatching mid-turn emits 1 pill on invNum 1 and 0 on invNum 2", async () => {
  const stateDir = tmp("brawn-midturn-pill-");
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };

    // Turn starts with 0 active jobs -> no pill on invNum 0.
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "implement feature", { invocationNum: 0 }), env),
      {},
    );

    // Model dispatches a job mid-turn -> invNum 1 emits the pill once.
    writeJob(stateDir, "dsh-101010-midturn", "running", CONVERSATION);
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "continue", { invocationNum: 1 }), env),
      expectedPill(),
    );

    // Subsequent invNum 2 in the same turn stays silent.
    assert.deepEqual(
      await run(preInvocation(CONVERSATION, "continue", { invocationNum: 2 }), env),
      {},
    );
  } finally {
    cleanup(stateDir);
  }
});

test("missed Stop(fullyIdle: true) recovers on next userStepIndex even when invNum 0 has 0 jobs and invNum 1 dispatches", async () => {
  const stateDir = tmp("brawn-missed-stop-midturn-");
  const artifactDir = tmp("brawn-missed-stop-brain-");
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-turn1", "running", CONVERSATION);
    const env = { PLUGIN_DATA: stateDir };

    // Turn 1 (step 1) emits pill and records panel_pill_turn_emitted: true, step 1.
    appendTranscriptUserInput(artifactDir, 1, "turn 1 prompt");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Turn 1 misses Stop(fullyIdle: true), and its job finishes before Turn 2.
    writeJob(stateDir, "dsh-101010-turn1", "completed", CONVERSATION);

    // Turn 2 (step 5) starts at invNum 0 with 0 active jobs -> clears stale lock & advances step.
    appendTranscriptUserInput(artifactDir, 5, "turn 2 prompt");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );

    // Turn 2 dispatches a new job mid-turn -> invNum 1 (userStepIndex: null) claims the pill once.
    writeJob(stateDir, "dsh-101010-turn2", "running", CONVERSATION);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 1,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // invNum 2 and same-turn subagent wakeup (invNum 0, still step 5) stay silent.
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 2,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );
  } finally {
    cleanup(stateDir);
    cleanup(artifactDir);
  }
});

test("transcript USER_INPUT step_index suppresses repeat pills across Stop(fullyIdle: true) and autonomous [Brawn] wakes until a new human message arrives", async () => {
  const stateDir = tmp("brawn-pill-autonomous-");
  const artifactDir = tmp("brawn-pill-autonomous-brain-");
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };

    // Turn 1 starts at step_index: 0 with 0 active jobs on invNum 0 (records step 0),
    // then dispatches a job mid-turn on invNum 1 -> emits 1 pill and inherits step 0.
    appendTranscriptUserInput(artifactDir, 0, "kick off autonomous loop");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );
    writeJob(stateDir, "dsh-101010-auto1", "running", CONVERSATION);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 1,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Turn 1 ends with Stop(fullyIdle: true). Because step_index: 0 is recorded,
    // autonomous [Brawn] completion wakes sharing step_index: 0 must emit 0 pills.
    await run(stopEvent(CONVERSATION, true), env);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "[Brawn] job finished", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );

    // Autonomous wake dispatches a new job mid-turn (invNum: 1, still step 0) -> 0 pills.
    writeJob(stateDir, "dsh-101010-auto2", "running", CONVERSATION);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 1,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );

    // Another Stop(fullyIdle: true) + autonomous wake -> still 0 pills.
    await run(stopEvent(CONVERSATION, true), env);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "[Brawn] job 2 finished", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );

    // New human USER_INPUT at step_index: 15 with an active job on invNum 0 -> emits 1 pill again.
    appendTranscriptUserInput(artifactDir, 15, "second human message");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Subsequent Stop + autonomous wake at step 15 -> 0 pills.
    await run(stopEvent(CONVERSATION, true), env);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "[Brawn] wake at step 15", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );
  } finally {
    cleanup(stateDir);
    cleanup(artifactDir);
  }
});

test("new human USER_INPUT step_index after Stop(fullyIdle: true) also emits 1 pill when jobs are dispatched mid-turn on invNum 1", async () => {
  const stateDir = tmp("brawn-pill-autonomous-midturn-");
  const artifactDir = tmp("brawn-pill-autonomous-midturn-brain-");
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-step0", "running", CONVERSATION);
    const env = { PLUGIN_DATA: stateDir };

    // Turn 1 (step_index: 0) emits 1 pill on invNum 0.
    appendTranscriptUserInput(artifactDir, 0, "first human prompt");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Turn 1 finishes and its job completes.
    await run(stopEvent(CONVERSATION, true), env);
    writeJob(stateDir, "dsh-101010-step0", "completed", CONVERSATION);

    // New human USER_INPUT at step_index: 15 starts with 0 active jobs on invNum 0 ->
    // clears panel_pill_turn_emitted and advances panel_pill_user_step_idx to 15.
    appendTranscriptUserInput(artifactDir, 15, "new human prompt");
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );

    // Mid-turn job dispatch on invNum 1 emits 1 pill.
    writeJob(stateDir, "dsh-101010-step15", "running", CONVERSATION);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "", {
          invocationNum: 1,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      expectedPill(),
    );

    // Stop + autonomous wake still at step 15 emits 0 pills.
    await run(stopEvent(CONVERSATION, true), env);
    assert.deepEqual(
      await run(
        preInvocation(CONVERSATION, "[Brawn] step 15 wake", {
          invocationNum: 0,
          artifactDirectoryPath: artifactDir,
        }),
        env,
      ),
      {},
    );
  } finally {
    cleanup(stateDir);
    cleanup(artifactDir);
  }
});
